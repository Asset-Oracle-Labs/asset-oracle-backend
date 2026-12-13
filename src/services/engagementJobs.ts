import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { lagosNow } from "./opsReports.js";
import { notifyOnce, notifyPostOnce, resetMenuButton, scheduledPostOn, telegramConfigured } from "./telegramNotifier.js";
import { biggestQuestionPost, channelCardSvg, marketOfTheDayPost, weeklyWinnersPost, type ChannelMarket, type ChannelPost } from "./channelPosts.js";
import { renderCardPng } from "./postCards.js";
import { watchClosingPost, watchOddsPost, watchSettledPost } from "./personalAlertText.js";
import { linkedChats, sendPersonalAlertOnce, telegramAlertsAvailable } from "./telegramLinks.js";
import { competitionReviewText, lagosWeek, oddsMoved, recapPostText, yesPercent, type RecapMarket } from "./engagementRules.js";
import { competitionApproval, competitionPosted, competitionReview, currentManager, markCompetitionPosted, initializeEngagementStore, marketsWithStakes } from "./engagementStore.js";
import { getMarketOfTheDay } from "./marketOfTheDay.js";

/**
 * Milestone 5 bot jobs, run from the lifecycle worker on every pass. Each one is guarded so it sends at most once
 * (per day, per week or per market) and never throws: engagement must never get in the way of settling markets.
 *  - The Asset Oracle main channel (owner, 13 Dec 2026): "Today's biggest question" in the morning and the market of
 *    the day, each as a picture card with buttons (channelPosts.ts, postCards.ts).
 *  - The evening results recap to the team group (TELEGRAM_TEAM_CHAT_ID, once called the social group).
 *  - Weekly competition: on Monday morning last week's top 10 (with flags) goes to the admin group for the owner to
 *    check; the winners go to the main channel only once the owner approves them (deep audit D3). Prizes are paid by hand.
 *  - Watchlist alerts to people who connected Telegram: odds moved 10+ points, closing within an hour, settled.
 *  - The bot's menu button kept as Telegram's normal menu (the mini app is removed), checked once a day.
 */

const hourFrom = (value: string | undefined, fallback: number) => Math.min(23, Math.max(0, Math.trunc(Number(value ?? fallback)) || fallback));

/** The stake token, for pool sizes in posts. The lifecycle worker passes what it read from the chain. */
export type PostToken = { decimals: number; symbol: string };
const defaultToken = (): PostToken => ({ decimals: NETWORK.feeToken.decimals ?? 6, symbol: NETWORK.feeToken.symbol });

function siteUrl(): string {
  return (process.env.PUBLIC_SITE_URL?.trim() || NETWORK.corsOrigins[0] || "").replace(/\/$/, "");
}

async function onceToday(key: string): Promise<boolean> {
  await database.query("CREATE TABLE IF NOT EXISTS bot_periodic_tasks (task_key TEXT PRIMARY KEY, ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  const claimed = await database.query("INSERT INTO bot_periodic_tasks (task_key) VALUES ($1) ON CONFLICT (task_key) DO NOTHING", [key]);
  return claimed.rowCount === 1;
}

const dateLabel = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** Whole tokens from an amount in the token's smallest units (a decimal string). */
export function wholeTokens(atomic: string, decimals: number): number {
  const value = BigInt(atomic || "0");
  const unit = 10n ** BigInt(Math.max(0, decimals));
  return Number(value / unit) + Number(value % unit) / Number(unit);
}

type StakedMarket = Awaited<ReturnType<typeof marketsWithStakes>> extends Map<string, infer M> ? M : never;

export function channelMarket(market: StakedMarket, token: PostToken): ChannelMarket {
  return {
    id: market.market_id,
    question: market.question,
    category: market.category ?? null,
    yesPercent: yesPercent(BigInt(market.yes_total), BigInt(market.no_total)),
    people: market.people,
    pool: wholeTokens(market.yes_total, token.decimals) + wholeTokens(market.no_total, token.decimals),
    closesAt: new Date(market.closes_at).toISOString(),
  };
}

/** A channel post, as a picture card with its caption (or as text with buttons if the picture cannot be made). */
export function sendChannelPost(key: string, post: ChannelPost, audience: "channel" | "team" = "channel"): Promise<boolean> {
  return notifyPostOnce(key, post, async () => renderCardPng(channelCardSvg(post)), audience);
}

/** The markets for "Today's biggest question": open, closing within 48 hours, most predictors first. */
export function biggestQuestionMarkets(markets: readonly StakedMarket[], now: number, token: PostToken): ChannelMarket[] {
  return markets
    .filter((market) => market.outcome === null && new Date(market.closes_at).getTime() > now && new Date(market.closes_at).getTime() < now + 48 * 3_600_000)
    .sort((a, b) => b.people - a.people || new Date(a.closes_at).getTime() - new Date(b.closes_at).getTime())
    .slice(0, 5)
    .map((market) => channelMarket(market, token));
}

/** Today's market of the day as a channel post, with its crowd figures where the market is on chain. */
export async function marketOfTheDayChannelPost(now: number, token: PostToken, markets?: Map<string, StakedMarket>): Promise<ChannelPost | null> {
  const motd = await getMarketOfTheDay(now).catch(() => null);
  if (!motd) return null;
  const staked = motd.onchainMarketId ? (markets ?? await marketsWithStakes([motd.onchainMarketId])).get(motd.onchainMarketId) : undefined;
  return marketOfTheDayPost(
    { question: motd.question, reason: motd.reason, marketId: motd.onchainMarketId, category: motd.category, closesAt: motd.closesAt },
    staked ? channelMarket(staked, token) : null,
    siteUrl(), token.symbol, now,
  );
}

export async function sendChannelAndTeamPosts(now = Date.now(), env: NodeJS.ProcessEnv = process.env, token: PostToken = defaultToken()): Promise<void> {
  const channel = telegramConfigured("channel");
  // Testnet sends no evening recap to the team group (owner, 13 Dec 2026).
  const team = scheduledPostOn("recap") && telegramConfigured("team");
  if (!channel && !team) return;
  const clock = lagosNow(now);
  const site = siteUrl();
  const byId = await marketsWithStakes();
  const markets = [...byId.values()];
  if (channel && clock.hour >= hourFrom(env.SOCIAL_MORNING_HOUR_LAGOS, 9)) {
    const post = biggestQuestionPost(biggestQuestionMarkets(markets, now, token), site, token.symbol, now);
    if (post) await sendChannelPost(`channel-morning:${clock.date}`, post);
  }
  // Market of the day goes to the main channel (never the admin group), once a day from 08:00 Lagos.
  if (channel && clock.hour >= hourFrom(env.SOCIAL_MOTD_HOUR_LAGOS, 8)) {
    const post = await marketOfTheDayChannelPost(now, token, byId);
    if (post) await sendChannelPost(`channel-motd:${clock.date}`, post);
  }
  if (team && clock.hour >= hourFrom(env.SOCIAL_RECAP_HOUR_LAGOS, 21)) {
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
    if (text) await notifyOnce(`social-recap:${clock.date}`, text, "team");
  }
}

/**
 * Weekly competition (deep audit D3). Monday from 09:00 Lagos: last week's top 10, ranked by win rate, with any
 * wallet that kept taking another's opposite side, to the admin group for the owner to check. The winners go to the
 * main channel only after the owner approves them in Admin → Competition (checked on every pass, any day).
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

/** The approved winners of a week, as a post (or null when there are none). */
export async function approvedWinnersPost(weekKey: string): Promise<ChannelPost | null | undefined> {
  const approval = await competitionApproval(weekKey);
  if (!approval || !approval.winners.length) return null;
  const review = await competitionReview(Date.parse(`${weekKey}T12:00:00+01:00`) + 7 * 86_400_000);
  if (review.week !== weekKey) return undefined;
  const byWallet = new Map(review.top.map((row) => [row.wallet, row]));
  const winners = approval.winners.map((wallet) => byWallet.get(wallet)).filter((row): row is NonNullable<typeof row> => Boolean(row));
  return weeklyWinnersPost(weekKey, winners, review.prizes, review.minimumSettled, siteUrl());
}

/** The approved winners of a week to the main channel, once. Mainnet only: testnet never posts winners. */
export async function postApprovedWinners(weekKey: string): Promise<boolean> {
  if (!scheduledPostOn("winners") || !telegramConfigured("channel")) return false;
  const post = await approvedWinnersPost(weekKey);
  if (post === undefined) return false;
  const sent = post ? await sendChannelPost(`competition-winners:${weekKey}`, post) : false;
  if (sent || !post) await markCompetitionPosted(weekKey, "winners");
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
    const share = yesPercent(BigInt(market.yes_total), BigInt(market.no_total));
    const closesMs = new Date(market.closes_at).getTime();
    if (market.outcome !== null) {
      if (chat && await sendPersonalAlertOnce(`watch-settled:${row.market_id}:${row.wallet}`, chat, watchSettledPost(market.question, Number(market.outcome), row.market_id, site))) sent++;
      await database.query("UPDATE engagement_watchlist SET settle_alerted = TRUE WHERE wallet = $1 AND manager = $2 AND market_id = $3", [row.wallet, currentManager(), row.market_id]);
      continue;
    }
    if (!row.close_alerted && closesMs > now && closesMs - now <= 3_600_000) {
      if (chat && await sendPersonalAlertOnce(`watch-closing:${row.market_id}:${row.wallet}`, chat, watchClosingPost(market.question, share, row.market_id, site))) sent++;
      await database.query("UPDATE engagement_watchlist SET close_alerted = TRUE WHERE wallet = $1 AND manager = $2 AND market_id = $3", [row.wallet, currentManager(), row.market_id]);
    }
    const previous = row.last_yes_pct === null ? null : Number(row.last_yes_pct);
    if (oddsMoved(previous, share) && closesMs > now) {
      if (chat && await sendPersonalAlertOnce(`watch-odds:${row.market_id}:${row.wallet}:${Math.round(share)}`, chat, watchOddsPost(market.question, previous!, share, row.market_id, site))) sent++;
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
export async function runEngagementJobs(now = Date.now(), token: PostToken = defaultToken()): Promise<void> {
  for (const [name, job] of [
    ["channel and team posts", () => sendChannelAndTeamPosts(now, process.env, token)],
    ["competition winners", () => announceCompetitionWinners(now)],
    ["watchlist alerts", () => sendWatchlistAlerts(now)],
    ["menu button (mini app removed)", () => removeMiniAppButton()],
  ] as const) {
    try { await job(); } catch (error) { console.warn(`Engagement job "${name}" skipped:`, error instanceof Error ? error.message.slice(0, 160) : "unknown error"); }
  }
}
