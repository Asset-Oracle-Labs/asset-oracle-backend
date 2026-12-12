import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { lagosNow } from "./opsReports.js";
import { notifyOnce, resetMenuButton, telegramConfigured } from "./telegramNotifier.js";
import { linkedChats, sendPersonalAlertOnce, telegramAlertsAvailable } from "./telegramLinks.js";
import { competitionReviewText, escapeHtml, lagosWeek, marketOfTheDayPostText, morningPostText, oddsMoved, recapPostText, winnersPostText, yesPercent, type PostMarket, type RecapMarket } from "./engagementRules.js";
import { competitionApproval, competitionPosted, competitionReview, currentManager, markCompetitionPosted, initializeEngagementStore, marketsWithStakes } from "./engagementStore.js";
import { getMarketOfTheDay } from "./marketOfTheDay.js";

/**
 * Milestone 5 bot jobs, run from the lifecycle worker on every pass. Each one is guarded so it sends at most once
 * (per day, per week or per market) and never throws: engagement must never get in the way of settling markets.
 *  - Morning "big questions" post and evening results recap to the social team's group (TELEGRAM_SOCIAL_CHAT_ID).
 *  - Weekly competition: on Monday morning last week's top 10 (with flags) goes to the admin group for the owner to
 *    check; the winners go to the social group only once the owner approves them (deep audit D3). Prizes are paid by hand.
 *  - Watchlist alerts to people who connected Telegram: odds moved 10+ points, closing within an hour, settled.
 *  - The bot's menu button kept as Telegram's normal menu (the mini app is removed), checked once a day.
 */

const hourFrom = (value: string | undefined, fallback: number) => Math.min(23, Math.max(0, Math.trunc(Number(value ?? fallback)) || fallback));

function siteUrl(): string {
  return (process.env.PUBLIC_SITE_URL?.trim() || NETWORK.corsOrigins[0] || "").replace(/\/$/, "");
}

async function onceToday(key: string): Promise<boolean> {
  await database.query("CREATE TABLE IF NOT EXISTS bot_periodic_tasks (task_key TEXT PRIMARY KEY, ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  const claimed = await database.query("INSERT INTO bot_periodic_tasks (task_key) VALUES ($1) ON CONFLICT (task_key) DO NOTHING", [key]);
  return claimed.rowCount === 1;
}

const dateLabel = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

export async function sendSocialPosts(now = Date.now(), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!telegramConfigured("social")) return;
  const clock = lagosNow(now);
  const site = siteUrl();
  const markets = [...(await marketsWithStakes()).values()];
  if (clock.hour >= hourFrom(env.SOCIAL_MORNING_HOUR_LAGOS, 9)) {
    const open = markets
      .filter((market) => market.outcome === null && new Date(market.closes_at).getTime() > now && new Date(market.closes_at).getTime() < now + 48 * 3_600_000)
      .sort((a, b) => b.people - a.people || new Date(a.closes_at).getTime() - new Date(b.closes_at).getTime())
      .slice(0, 5)
      .map((market): PostMarket => ({ id: market.market_id, question: market.question, yesPercent: yesPercent(BigInt(market.yes_total), BigInt(market.no_total)), people: market.people, closesAt: new Date(market.closes_at).toISOString() }));
    const text = morningPostText(open, site, dateLabel(clock.date));
    if (text) await notifyOnce(`social-morning:${clock.date}`, text, "social");
  }
  // Market of the day goes to the social group (never the admin group), once a day from 08:00 Lagos.
  if (clock.hour >= hourFrom(env.SOCIAL_MOTD_HOUR_LAGOS, 8)) {
    const motd = await getMarketOfTheDay(now).catch(() => null);
    if (motd) await notifyOnce(`social-motd:${clock.date}`, marketOfTheDayPostText({ question: motd.question, reason: motd.reason, marketId: motd.onchainMarketId }, site, dateLabel(clock.date)), "social");
  }
  if (clock.hour >= hourFrom(env.SOCIAL_RECAP_HOUR_LAGOS, 21)) {
    const settledToday = await database.query<{ market_id: string }>(
      `SELECT market_id::text FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'MarketFinalized'
         AND to_char(block_timestamp AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') = $3`,
      [NETWORK.chainId, currentManager(), clock.date],
    );
    const ids = new Set(settledToday.rows.map((row) => row.market_id));
    const recap = markets.filter((market) => ids.has(market.market_id) && market.outcome !== null)
      .sort((a, b) => b.people - a.people)
      .map((market): RecapMarket => {
        const yes = BigInt(market.yes_total); const no = BigInt(market.no_total);
        return { id: market.market_id, question: market.question, outcome: Number(market.outcome), favourite: market.people >= 2 && yes !== no ? (yes > no ? "YES" : "NO") : null };
      });
    const text = recapPostText(recap, site, dateLabel(clock.date));
    if (text) await notifyOnce(`social-recap:${clock.date}`, text, "social");
  }
}

/**
 * Weekly competition (deep audit D3). Monday from 09:00 Lagos: last week's top 10, ranked by win rate, with any
 * wallet that kept taking another's opposite side, to the admin group for the owner to check. The winners go to the
 * social group only after the owner approves them in Admin → Competition (checked on every pass, any day).
 */
export async function announceCompetitionWinners(now = Date.now()): Promise<void> {
  const clock = lagosNow(now);
  const thisWeek = lagosWeek(now);
  const lastWeekKey = lagosWeek(thisWeek.startMs - 60_000).key;
  const posted = await competitionPosted(lastWeekKey);
  if (telegramConfigured("admin") && !posted.review && !posted.approved && clock.date === thisWeek.key && clock.hour >= 9) {
    const review = await competitionReview(now);
    const text = competitionReviewText(review.week, review.top, review.minimumSettled, review.prizes);
    if (!text || await notifyOnce(`competition-review:${review.week}`, text, "admin")) await markCompetitionPosted(review.week, "review");
  }
  if (posted.approved && !posted.winners) await postApprovedWinners(lastWeekKey);
}

/** The approved winners of a week to the social group, once. */
export async function postApprovedWinners(weekKey: string): Promise<boolean> {
  if (!telegramConfigured("social")) return false;
  const approval = await competitionApproval(weekKey);
  if (!approval || !approval.winners.length) return false;
  const review = await competitionReview(Date.parse(`${weekKey}T12:00:00+01:00`) + 7 * 86_400_000);
  if (review.week !== weekKey) return false;
  const byWallet = new Map(review.top.map((row) => [row.wallet, row]));
  const winners = approval.winners.map((wallet) => byWallet.get(wallet)).filter((row): row is NonNullable<typeof row> => Boolean(row));
  const text = winnersPostText(weekKey, winners, review.prizes, siteUrl());
  const sent = text ? await notifyOnce(`competition-winners:${weekKey}`, text, "social") : false;
  if (sent || !text) await markCompetitionPosted(weekKey, "winners");
  return sent;
}

/** Alerts for people who follow a market and connected Telegram. */
export async function sendWatchlistAlerts(now = Date.now()): Promise<number> {
  if (!telegramAlertsAvailable()) return 0;
  await initializeEngagementStore();
  const rows = await database.query<{ wallet: string; market_id: string; last_yes_pct: string | null; close_alerted: boolean; settle_alerted: boolean }>(
    "SELECT wallet, market_id::text, last_yes_pct::text, close_alerted, settle_alerted FROM engagement_watchlist WHERE manager = $1 AND settle_alerted = FALSE LIMIT 2000",
    [currentManager()],
  );
  if (!rows.rows.length) return 0;
  const chats = await linkedChats([...new Set(rows.rows.map((row) => row.wallet))]);
  const markets = await marketsWithStakes([...new Set(rows.rows.map((row) => row.market_id))]);
  const site = siteUrl();
  let sent = 0;
  for (const row of rows.rows) {
    const market = markets.get(row.market_id);
    if (!market) continue;
    const chat = chats.get(row.wallet);
    const link = `${site}/markets/${row.market_id}`;
    const question = escapeHtml(market.question);
    const share = yesPercent(BigInt(market.yes_total), BigInt(market.no_total));
    const closesMs = new Date(market.closes_at).getTime();
    if (market.outcome !== null) {
      const result = market.outcome === 1 ? "YES" : market.outcome === 2 ? "NO" : "refunded";
      if (chat && await sendPersonalAlertOnce(`watch-settled:${row.market_id}:${row.wallet}`, chat, `⭐ A market you follow settled: <b>${result}</b>\n${question}\n${link}`)) sent++;
      await database.query("UPDATE engagement_watchlist SET settle_alerted = TRUE WHERE wallet = $1 AND manager = $2 AND market_id = $3", [row.wallet, currentManager(), row.market_id]);
      continue;
    }
    if (!row.close_alerted && closesMs > now && closesMs - now <= 3_600_000) {
      if (chat && await sendPersonalAlertOnce(`watch-closing:${row.market_id}:${row.wallet}`, chat, `⭐ Closing within the hour (crowd ${Math.round(share)}% YES)\n${question}\n${link}`)) sent++;
      await database.query("UPDATE engagement_watchlist SET close_alerted = TRUE WHERE wallet = $1 AND manager = $2 AND market_id = $3", [row.wallet, currentManager(), row.market_id]);
    }
    const previous = row.last_yes_pct === null ? null : Number(row.last_yes_pct);
    if (oddsMoved(previous, share) && closesMs > now) {
      if (chat && await sendPersonalAlertOnce(`watch-odds:${row.market_id}:${row.wallet}:${Math.round(share)}`, chat, `⭐ The crowd moved: ${Math.round(previous!)}% → ${Math.round(share)}% YES\n${question}\n${link}`)) sent++;
      await database.query("UPDATE engagement_watchlist SET last_yes_pct = $4 WHERE wallet = $1 AND manager = $2 AND market_id = $3", [row.wallet, currentManager(), row.market_id, share]);
    }
  }
  return sent;
}

export async function removeMiniAppButton(): Promise<void> {
  if (!process.env.TELEGRAM_BOT_TOKEN?.trim()) return;
  if (!(await onceToday(`menu-button-default:${lagosNow(Date.now()).date}`))) return;
  if (!(await resetMenuButton())) console.warn("Telegram did not accept resetting the bot's menu button.");
}

/** Everything above, each step on its own so one failure never stops the others. */
export async function runEngagementJobs(now = Date.now()): Promise<void> {
  for (const [name, job] of [
    ["social posts", () => sendSocialPosts(now)],
    ["competition winners", () => announceCompetitionWinners(now)],
    ["watchlist alerts", () => sendWatchlistAlerts(now)],
    ["menu button (mini app removed)", () => removeMiniAppButton()],
  ] as const) {
    try { await job(); } catch (error) { console.warn(`Engagement job "${name}" skipped:`, error instanceof Error ? error.message.slice(0, 160) : "unknown error"); }
  }
}
