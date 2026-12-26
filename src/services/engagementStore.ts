import { database } from "../config/database.js";
import { queryWithFingerprintCache } from "./fingerprintCache.js";
import { NETWORK } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { isTeamWallet, refreshKnownValidators } from "./referralEligibility.js";
import { isEarlyTester } from "./earlyTesters.js";
import { isAmbassador } from "./ambassadors.js";
import { withUsernames } from "./profileStore.js";
import { safeUploadedImage } from "./uploadedImage.js";
import {
  LEADERBOARD_MIN_SETTLED, PRACTICE_MAX_PICK, PRACTICE_RESET_BELOW, PRACTICE_START,
  badgesFor, competitionMinSettled, lagosWeek, oppositeSideFlags, practiceBalance, practiceOdds, practicePayout, rankCompetition, winStreaks, yesPercent,
  type CompetitionRow, type OppositeFlag,
} from "./engagementRules.js";

/**
 * Milestone 5 (engagement) data: watchlist, comments, stats, leaderboards, the weekly competition and practice mode.
 * Markets are those on the current Markets contract (the ones the site shows), keyed by their on-chain number.
 */

export const currentManager = (): string => (CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS || "").toLowerCase();

let ready: Promise<void> | null = null;
export function initializeEngagementStore(): Promise<void> {
  ready ??= (async () => {
    await database.query(`CREATE TABLE IF NOT EXISTS engagement_watchlist (
      wallet TEXT NOT NULL, manager TEXT NOT NULL, market_id NUMERIC(78, 0) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_yes_pct NUMERIC, close_alerted BOOLEAN NOT NULL DEFAULT FALSE, settle_alerted BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (wallet, manager, market_id))`);
    await database.query(`CREATE TABLE IF NOT EXISTS market_comments (
      id BIGSERIAL PRIMARY KEY, manager TEXT NOT NULL, market_id NUMERIC(78, 0) NOT NULL, wallet TEXT NOT NULL,
      body TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), hidden BOOLEAN NOT NULL DEFAULT FALSE,
      hidden_by TEXT, reports INTEGER NOT NULL DEFAULT 0)`);
    await database.query("CREATE INDEX IF NOT EXISTS market_comments_market_idx ON market_comments (manager, market_id, created_at DESC)");
    await database.query(`CREATE TABLE IF NOT EXISTS market_comment_reports (
      comment_id BIGINT NOT NULL REFERENCES market_comments(id) ON DELETE CASCADE, wallet TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (comment_id, wallet))`);
    await database.query(`CREATE TABLE IF NOT EXISTS competition_weeks (
      week TEXT PRIMARY KEY, prizes TEXT, sponsor TEXT, updated_by TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    // Deep audit D3: the winners the owner approved (a JSON list of wallets, best first), and who approved them.
    await database.query("ALTER TABLE competition_weeks ADD COLUMN IF NOT EXISTS approved_winners TEXT");
    await database.query("ALTER TABLE competition_weeks ADD COLUMN IF NOT EXISTS approved_by TEXT");
    await database.query("ALTER TABLE competition_weeks ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ");
    await database.query("ALTER TABLE competition_weeks ADD COLUMN IF NOT EXISTS review_posted_at TIMESTAMPTZ");
    await database.query("ALTER TABLE competition_weeks ADD COLUMN IF NOT EXISTS winners_posted_at TIMESTAMPTZ");
    await database.query(`CREATE TABLE IF NOT EXISTS practice_picks (
      wallet TEXT NOT NULL, manager TEXT NOT NULL, market_id NUMERIC(78, 0) NOT NULL, yes BOOLEAN NOT NULL,
      amount INTEGER NOT NULL CHECK (amount > 0), odds_pct INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (wallet, manager, market_id))`);
    await database.query(`CREATE TABLE IF NOT EXISTS practice_top_ups (
      wallet TEXT NOT NULL, amount INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

type MarketRow = { market_id: string; question: string; category: string; closes_at: Date | string; yes_total: string; no_total: string; people: number; stakes: number; outcome: number | null };

/** Published markets on the current contract with their stakes and (when settled) outcome. */
export async function marketsWithStakes(ids?: string[]): Promise<Map<string, MarketRow>> {
  const manager = currentManager();
  // The bot reads every market's totals on each pass: the rows travel only when they changed (see fingerprintCache.ts).
  const rows = await queryWithFingerprintCache<MarketRow>(
    database,
    `SELECT p.onchain_market_id AS market_id, p.question, p.category, p."closesAt" AS closes_at,
            COALESCE(s.yes_total, '0') AS yes_total, COALESCE(s.no_total, '0') AS no_total, COALESCE(s.people, 0)::int AS people,
            COALESCE(s.stakes, 0)::int AS stakes, f.outcome
       FROM market_proposals p
       LEFT JOIN (SELECT market_id, SUM(gross_amount) FILTER (WHERE yes_side IS TRUE)::text AS yes_total,
                         SUM(gross_amount) FILTER (WHERE yes_side IS FALSE)::text AS no_total, COUNT(DISTINCT wallet_address) AS people,
                         COUNT(*) AS stakes
                    FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' GROUP BY market_id) s
              ON s.market_id::text = p.onchain_market_id
       LEFT JOIN LATERAL (SELECT outcome FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'MarketFinalized'
                            AND market_id::text = p.onchain_market_id ORDER BY block_number DESC LIMIT 1) f ON TRUE
      WHERE p.onchain_chain_id = $1 AND lower(p.onchain_manager_address) = $2 AND p.onchain_market_id IS NOT NULL
        AND p.status = 'APPROVED' AND p.visibility = 'PUBLIC' ${ids ? "AND p.onchain_market_id = ANY($3::text[])" : ""}`,
    ids ? [NETWORK.chainId, manager, ids] : [NETWORK.chainId, manager],
  );
  return new Map(rows.map((row) => [row.market_id, row]));
}

// ---------------------------------------------------------------- watchlist

export async function setWatch(wallet: string, marketId: string, watch: boolean): Promise<void> {
  await initializeEngagementStore();
  if (watch) {
    const market = (await marketsWithStakes([marketId])).get(marketId);
    if (!market) throw new Error("Market not found.");
    await database.query(
      "INSERT INTO engagement_watchlist (wallet, manager, market_id, last_yes_pct) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
      [wallet, currentManager(), marketId, yesPercent(BigInt(market.yes_total), BigInt(market.no_total))],
    );
  } else {
    await database.query("DELETE FROM engagement_watchlist WHERE wallet = $1 AND manager = $2 AND market_id = $3", [wallet, currentManager(), marketId]);
  }
}

export async function listWatch(wallet: string) {
  await initializeEngagementStore();
  const rows = await database.query<{ market_id: string; last_yes_pct: string | null }>(
    "SELECT market_id::text, last_yes_pct::text FROM engagement_watchlist WHERE wallet = $1 AND manager = $2 ORDER BY created_at DESC LIMIT 200",
    [wallet, currentManager()],
  );
  const markets = await marketsWithStakes(rows.rows.map((row) => row.market_id));
  return rows.rows.flatMap((row) => {
    const market = markets.get(row.market_id);
    if (!market) return [];
    return [{
      marketId: row.market_id, question: market.question, closesAt: new Date(market.closes_at).toISOString(),
      yesPercent: yesPercent(BigInt(market.yes_total), BigInt(market.no_total)),
      followedAtYesPercent: row.last_yes_pct === null ? null : Number(row.last_yes_pct),
      people: market.people, outcome: market.outcome,
    }];
  });
}

// ---------------------------------------------------------------- comments

/**
 * A market's comments. `manager` picks the contract: the markets contract by default, or the match cards contract,
 * whose cards keep their comments under their card number (owner, 26 Dec 2026).
 */
export async function listComments(marketId: string, manager: string = currentManager()) {
  await initializeEngagementStore();
  const rows = await database.query<{ id: string; wallet: string; body: string; created_at: Date }>(
    "SELECT id::text, wallet, body, created_at FROM market_comments WHERE manager = $1 AND market_id = $2 AND hidden = FALSE ORDER BY created_at DESC LIMIT 100",
    [manager.toLowerCase(), marketId],
  );
  await refreshKnownValidators();
  return rows.rows.map((row) => ({ id: row.id, wallet: row.wallet, body: row.body, createdAt: new Date(row.created_at).toISOString(), team: isTeamWallet(row.wallet) }));
}

/** Posts a comment; at most one every 30 seconds and 20 a day per wallet. */
export async function addComment(wallet: string, marketId: string, body: string, card?: { manager: string; exists: (cardId: string) => Promise<boolean> }): Promise<{ id: string }> {
  await initializeEngagementStore();
  if (card ? !(await card.exists(marketId)) : !(await marketsWithStakes([marketId])).has(marketId)) throw new Error("Market not found.");
  const recent = await database.query<{ last: Date | null; today: string }>(
    "SELECT MAX(created_at) AS last, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::text AS today FROM market_comments WHERE wallet = $1",
    [wallet],
  );
  const last = recent.rows[0]?.last;
  if (last && Date.now() - new Date(last).getTime() < 30_000) throw new Error("Wait a few seconds before commenting again.");
  if (Number(recent.rows[0]?.today ?? 0) >= 20) throw new Error("You've reached today's limit of 20 comments.");
  const inserted = await database.query<{ id: string }>(
    "INSERT INTO market_comments (manager, market_id, wallet, body) VALUES ($1, $2, $3, $4) RETURNING id::text",
    [card ? card.manager.toLowerCase() : currentManager(), marketId, wallet, body],
  );
  return { id: inserted.rows[0].id };
}

/** One report per wallet per comment; a comment with 5 reports is hidden until a moderator looks. */
export async function reportComment(wallet: string, commentId: string): Promise<void> {
  await initializeEngagementStore();
  const added = await database.query("INSERT INTO market_comment_reports (comment_id, wallet) VALUES ($1, $2) ON CONFLICT DO NOTHING", [commentId, wallet]);
  if ((added.rowCount ?? 0) > 0) {
    await database.query("UPDATE market_comments SET reports = reports + 1, hidden = CASE WHEN reports + 1 >= 5 THEN TRUE ELSE hidden END, hidden_by = CASE WHEN reports + 1 >= 5 AND hidden_by IS NULL THEN 'reports' ELSE hidden_by END WHERE id = $1", [commentId]);
  }
}

export async function setCommentHidden(moderator: string, commentId: string, hidden: boolean): Promise<void> {
  await initializeEngagementStore();
  await database.query("UPDATE market_comments SET hidden = $2, hidden_by = $3 WHERE id = $1", [commentId, hidden, hidden ? moderator : null]);
}

/** For moderators: reported or recently hidden comments first, then the newest. */
export async function moderationQueue(cardsManager: string | null = null) {
  await initializeEngagementStore();
  const rows = await database.query<{ id: string; manager: string; market_id: string; wallet: string; body: string; created_at: Date; hidden: boolean; hidden_by: string | null; reports: number }>(
    `SELECT id::text, manager, market_id::text, wallet, body, created_at, hidden, hidden_by, reports FROM market_comments
      WHERE manager = $1 OR manager = $2 ORDER BY (reports > 0 OR hidden) DESC, created_at DESC LIMIT 100`,
    [currentManager(), (cardsManager ?? "").toLowerCase()],
  );
  const isCard = (row: { manager?: string }) => Boolean(cardsManager) && row.manager === cardsManager!.toLowerCase();
  const markets = await marketsWithStakes([...new Set(rows.rows.map((row) => row.market_id))]);
  return rows.rows.map((row) => ({
    id: row.id, marketId: row.market_id,
    question: isCard(row) ? `Match card #${row.market_id}` : markets.get(row.market_id)?.question ?? `Market #${row.market_id}`,
    wallet: row.wallet, body: row.body, createdAt: new Date(row.created_at).toISOString(), hidden: row.hidden, hiddenBy: row.hidden_by, reports: row.reports,
  }));
}

// ---------------------------------------------------------------- predictions (stats and leaderboards)

type Prediction = {
  wallet: string; marketId: string; question: string; category: string; side: "YES" | "NO"; sideShare: number; outcome: number | null; settledAt: Date | null;
  /** Only when one wallet's predictions are read: what the site needs to place the market in its Home categories. */
  market?: StatsMarket;
};

/**
 * A settled market as My stats places it in the site's Home categories (owner, 22 Dec 2026): Crypto, Sports, RWA,
 * Economics, Culture, Weather and Community, with their subcategories. The proposer's picture is left out (it can be
 * 30 KB); `community` says whether the site counts it as a Community market.
 */
export type StatsMarket = {
  question: string; description: string | null; category: string; closesAt: string | null; sport: string | null; origin: string | null;
  resolutionRule: { sourceId?: string | null; metric?: string | null; query?: Record<string, unknown> | null; refundIfUnchanged?: boolean | null } | null;
  community: boolean;
};

type StatsMarketRow = { description: string | null; closes_at: Date | string | null; sport: string | null; origin: string | null; rule: unknown };

/** Pure: the market details My stats needs, without the picture. Community: not made by the platform, and it carries a picture or is decided by validators. */
export function statsMarket(question: string, category: string, row: StatsMarketRow): StatsMarket {
  const rule = row.rule && typeof row.rule === "object" ? row.rule as Record<string, unknown> : null;
  const query = rule?.query && typeof rule.query === "object" ? { ...(rule.query as Record<string, unknown>) } : null;
  const picture = safeUploadedImage(query?.image) !== null;
  if (query) delete query.image;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const sourceId = text(rule?.sourceId);
  const automated = String(row.origin ?? "").toUpperCase() === "AUTOMATED";
  const closesAt = row.closes_at ? new Date(row.closes_at) : null;
  return {
    question, description: row.description, category,
    closesAt: closesAt && !Number.isNaN(closesAt.getTime()) ? closesAt.toISOString() : null,
    sport: row.sport, origin: row.origin,
    resolutionRule: rule ? { sourceId, metric: text(rule.metric), query, refundIfUnchanged: typeof rule.refundIfUnchanged === "boolean" ? rule.refundIfUnchanged : null } : null,
    community: !automated && (picture || (sourceId ?? "").trim().toLowerCase() === "human-validation"),
  };
}

/** Every wallet's prediction per market on the current contract: its bigger side, that side's crowd share, and the result. */
async function predictions(wallet?: string): Promise<Prediction[]> {
  const manager = currentManager();
  const rows = await database.query<{ wallet: string; market_id: string; mine_yes: string; mine_no: string; yes_total: string; no_total: string; outcome: number | null; settled_at: Date | null; question: string | null; category: string | null } & Partial<StatsMarketRow>>(
    `WITH mine AS (
       SELECT lower(wallet_address) AS wallet, market_id,
              COALESCE(SUM(gross_amount) FILTER (WHERE yes_side IS TRUE), 0)::text AS mine_yes,
              COALESCE(SUM(gross_amount) FILTER (WHERE yes_side IS FALSE), 0)::text AS mine_no
         FROM onchain_stats_events
        WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND wallet_address IS NOT NULL ${wallet ? "AND lower(wallet_address) = $3" : ""}
        GROUP BY lower(wallet_address), market_id
     ), totals AS (
       SELECT market_id, COALESCE(SUM(gross_amount) FILTER (WHERE yes_side IS TRUE), 0)::text AS yes_total,
              COALESCE(SUM(gross_amount) FILTER (WHERE yes_side IS FALSE), 0)::text AS no_total
         FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' GROUP BY market_id
     )
     SELECT m.wallet, m.market_id::text, m.mine_yes, m.mine_no, t.yes_total, t.no_total, f.outcome, f.block_timestamp AS settled_at, p.question, p.category
            ${wallet ? `, p.description, p.closes_at, p.sport, p.origin, p.rule` : ""}
       FROM mine m JOIN totals t ON t.market_id = m.market_id
       LEFT JOIN LATERAL (SELECT outcome, block_timestamp FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2
                            AND event_name = 'MarketFinalized' AND market_id = m.market_id ORDER BY block_number DESC LIMIT 1) f ON TRUE
       LEFT JOIN LATERAL (SELECT question, category${wallet ? `, description, "closesAt" AS closes_at, sport, origin, "resolutionRule" AS rule` : ""} FROM market_proposals WHERE onchain_chain_id = $1 AND lower(onchain_manager_address) = $2
                            AND onchain_market_id = m.market_id::text LIMIT 1) p ON TRUE`,
    wallet ? [NETWORK.chainId, manager, wallet] : [NETWORK.chainId, manager],
  );
  return rows.rows.map((row) => {
    const yesSide = BigInt(row.mine_yes) >= BigInt(row.mine_no);
    const share = yesPercent(BigInt(row.yes_total), BigInt(row.no_total));
    const question = row.question ?? `Market #${row.market_id}`;
    const category = row.category ?? "Other";
    return {
      wallet: row.wallet, marketId: row.market_id, question, category,
      side: yesSide ? "YES" : "NO", sideShare: yesSide ? share : 100 - share, outcome: row.outcome, settledAt: row.settled_at,
      ...(wallet && row.category ? { market: statsMarket(question, category, {
        description: row.description ?? null, closes_at: row.closes_at ?? null, sport: row.sport ?? null, origin: row.origin ?? null, rule: row.rule ?? null,
      }) } : {}),
    } satisfies Prediction;
  });
}

const won = (prediction: Prediction) => (prediction.outcome === 1 && prediction.side === "YES") || (prediction.outcome === 2 && prediction.side === "NO");
const decided = (prediction: Prediction) => prediction.outcome === 1 || prediction.outcome === 2;

export async function walletStats(wallet: string) {
  await initializeEngagementStore();
  const mine = await predictions(wallet);
  const settled = mine.filter(decided).sort((a, b) => (a.settledAt?.getTime() ?? 0) - (b.settledAt?.getTime() ?? 0));
  const wins = settled.filter(won);
  const streaks = winStreaks(settled.map(won));
  const byCategory = new Map<string, { settled: number; wins: number }>();
  for (const prediction of settled) {
    const entry = byCategory.get(prediction.category) ?? { settled: 0, wins: 0 };
    entry.settled += 1;
    if (won(prediction)) entry.wins += 1;
    byCategory.set(prediction.category, entry);
  }
  const practice = await practiceSummary(wallet);
  const bestCalls = [...wins].sort((a, b) => a.sideShare - b.sideShare).slice(0, 3)
    .map((prediction) => ({ marketId: prediction.marketId, question: prediction.question, side: prediction.side, crowdWithYou: Math.round(prediction.sideShare) }));
  return {
    wallet,
    predictions: mine.length,
    settled: settled.length,
    wins: wins.length,
    winRate: settled.length ? Math.round((wins.length / settled.length) * 1000) / 10 : null,
    currentStreak: streaks.current,
    bestStreak: streaks.best,
    bestCalls,
    categories: [...byCategory.entries()].map(([category, value]) => ({ category, ...value })).sort((a, b) => b.settled - a.settled),
    // Each settled result with its market, so My stats can count it under the site's Home categories (owner, 22 Dec 2026).
    results: settled.map((prediction) => ({ marketId: prediction.marketId, won: won(prediction), market: prediction.market ?? null })),
    badges: badgesFor({
      predictions: mine.length, settled: settled.length, wins: wins.length, bestStreak: streaks.best,
      underdogWins: wins.filter((prediction) => prediction.sideShare <= 30).length,
      bestCategoryWins: Math.max(0, ...[...byCategory.values()].map((value) => value.wins)),
      practicePicks: practice.picks,
      earlyTester: await isEarlyTester(wallet).catch(() => false),
      ambassador: await isAmbassador(wallet).catch(() => false),
    }),
    practice: { balance: practice.balance, picks: practice.picks, settled: practice.settled, wins: practice.wins },
  };
}

/** Top predictors by wins (then win rate) among results settled in the period; team wallets left out. */
export async function predictorLeaderboard(options: { period: "week" | "all"; category?: string; now?: number }) {
  await initializeEngagementStore();
  await refreshKnownValidators();
  const week = lagosWeek(options.now ?? Date.now());
  const all = (await predictions()).filter((prediction) => decided(prediction) && prediction.settledAt
    && (options.period === "all" || (prediction.settledAt.getTime() >= week.startMs && prediction.settledAt.getTime() < week.endMs))
    && (!options.category || prediction.category.toLowerCase() === options.category.toLowerCase()));
  const byWallet = new Map<string, { settled: number; wins: number }>();
  for (const prediction of all) {
    if (isTeamWallet(prediction.wallet)) continue;
    const entry = byWallet.get(prediction.wallet) ?? { settled: 0, wins: 0 };
    entry.settled += 1;
    if (won(prediction)) entry.wins += 1;
    byWallet.set(prediction.wallet, entry);
  }
  const rows = [...byWallet.entries()]
    .filter(([, value]) => value.settled >= LEADERBOARD_MIN_SETTLED)
    .map(([wallet, value]) => ({ wallet, wins: value.wins, settled: value.settled, winRate: Math.round((value.wins / value.settled) * 1000) / 10 }))
    .sort((a, b) => b.wins - a.wins || b.winRate - a.winRate || a.wallet.localeCompare(b.wallet))
    .slice(0, 50)
    .map((row, index) => ({ rank: index + 1, ...row }));
  return { period: options.period, week: week.key, weekEndsAt: new Date(week.endMs).toISOString(), category: options.category ?? null, minimumSettled: LEADERBOARD_MIN_SETTLED, leaderboard: await withUsernames(rows) };
}

// ---------------------------------------------------------------- weekly competition

export type CompetitionStanding = CompetitionRow & { flags: OppositeFlag[] };

/**
 * The week's top 10 (deep audit D3): ranked by win rate with a minimum number of settled predictions, team wallets
 * left out, each with any wallet that kept taking its opposite side.
 */
export async function competitionStandings(now = Date.now()): Promise<{ week: ReturnType<typeof lagosWeek>; minimumSettled: number; top: CompetitionStanding[] }> {
  await initializeEngagementStore();
  await refreshKnownValidators();
  const week = lagosWeek(now);
  const minimumSettled = competitionMinSettled();
  const settled = (await predictions()).filter((prediction) => decided(prediction) && prediction.settledAt
    && prediction.settledAt.getTime() >= week.startMs && prediction.settledAt.getTime() < week.endMs && !isTeamWallet(prediction.wallet));
  const byWallet = new Map<string, { wins: number; settled: number }>();
  for (const prediction of settled) {
    const entry = byWallet.get(prediction.wallet) ?? { wins: 0, settled: 0 };
    entry.settled += 1;
    if (won(prediction)) entry.wins += 1;
    byWallet.set(prediction.wallet, entry);
  }
  const ranked = rankCompetition([...byWallet.entries()].map(([wallet, value]) => ({ wallet, ...value })), minimumSettled).slice(0, 10);
  const flags = oppositeSideFlags(settled.map((prediction) => ({ wallet: prediction.wallet, marketId: prediction.marketId, side: prediction.side })), ranked.map((row) => row.wallet));
  return { week, minimumSettled, top: ranked.map((row) => ({ ...row, flags: flags.get(row.wallet) ?? [] })) };
}

/** Public: this week's competition. Flags stay with the owner (Admin → Competition). */
export async function getCompetition(now = Date.now()) {
  await initializeEngagementStore();
  const week = lagosWeek(now);
  const row = (await database.query<{ prizes: string | null; sponsor: string | null }>("SELECT prizes, sponsor FROM competition_weeks WHERE week = $1", [week.key])).rows[0];
  const standings = await competitionStandings(now);
  return {
    week: week.key, endsAt: new Date(week.endMs).toISOString(), prizes: row?.prizes ?? null, sponsor: row?.sponsor ?? null,
    rankedBy: "win rate" as const, minimumSettled: standings.minimumSettled, ownerApproves: true,
    top: await withUsernames(standings.top.map(({ flags: _flags, ...rest }) => rest)),
  };
}

const lastWeekOf = (now: number) => lagosWeek(lagosWeek(now).startMs - 60_000);

/** The approval saved for a week: the approved wallets (best first) or null when the owner hasn't approved yet. */
export async function competitionApproval(weekKey: string): Promise<{ winners: string[]; approvedBy: string | null; approvedAt: string | null } | null> {
  await initializeEngagementStore();
  const row = (await database.query<{ approved_winners: string | null; approved_by: string | null; approved_at: Date | null }>(
    "SELECT approved_winners, approved_by, approved_at FROM competition_weeks WHERE week = $1", [weekKey])).rows[0];
  if (!row?.approved_winners) return null;
  let winners: string[] = [];
  try { const parsed = JSON.parse(row.approved_winners); if (Array.isArray(parsed)) winners = parsed.filter((value): value is string => typeof value === "string"); } catch { winners = []; }
  return { winners, approvedBy: row.approved_by, approvedAt: row.approved_at ? new Date(row.approved_at).toISOString() : null };
}

/** Cheap check before the heavy work: has the week's review or winners post already gone out? */
export async function competitionPosted(weekKey: string): Promise<{ review: boolean; winners: boolean; approved: boolean }> {
  await initializeEngagementStore();
  const row = (await database.query<{ review_posted_at: Date | null; winners_posted_at: Date | null; approved_winners: string | null }>(
    "SELECT review_posted_at, winners_posted_at, approved_winners FROM competition_weeks WHERE week = $1", [weekKey])).rows[0];
  return { review: Boolean(row?.review_posted_at), winners: Boolean(row?.winners_posted_at), approved: Boolean(row?.approved_winners) };
}

export async function markCompetitionPosted(weekKey: string, post: "review" | "winners"): Promise<void> {
  const column = post === "review" ? "review_posted_at" : "winners_posted_at";
  await database.query(
    `INSERT INTO competition_weeks (week, ${column}) VALUES ($1, NOW()) ON CONFLICT (week) DO UPDATE SET ${column} = NOW()`, [weekKey]);
}

/** Owner: last week's top 10 with flags, the prizes, and whether the winners are approved yet. */
export async function competitionReview(now = Date.now()) {
  const lastWeek = lastWeekOf(now);
  const standings = await competitionStandings(lastWeek.startMs + 1000);
  const prizes = (await database.query<{ prizes: string | null }>("SELECT prizes FROM competition_weeks WHERE week = $1", [lastWeek.key])).rows[0]?.prizes ?? null;
  return { week: lastWeek.key, minimumSettled: standings.minimumSettled, prizes, top: standings.top, approval: await competitionApproval(lastWeek.key) };
}

/**
 * Owner: approve last week's winners (deep audit D3). `wallets` is the list the owner keeps from the top 10, best
 * first; a flagged wallet the owner leaves out simply isn't a winner. Prizes are still paid by hand.
 */
export async function approveCompetition(owner: string, wallets: string[], now = Date.now()): Promise<{ week: string; winners: string[] }> {
  const review = await competitionReview(now);
  const allowed = new Set(review.top.map((row) => row.wallet));
  const chosen = [...new Set(wallets.map((wallet) => wallet.toLowerCase()))];
  if (!review.top.length) throw new Error("Nobody qualified last week, so there is nothing to approve.");
  if (chosen.some((wallet) => !allowed.has(wallet))) throw new Error("Approve only wallets from last week's top 10.");
  const ordered = review.top.map((row) => row.wallet).filter((wallet) => chosen.includes(wallet));
  await database.query(
    `INSERT INTO competition_weeks (week, approved_winners, approved_by, approved_at) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (week) DO UPDATE SET approved_winners = EXCLUDED.approved_winners, approved_by = EXCLUDED.approved_by, approved_at = NOW()`,
    [review.week, JSON.stringify(ordered), owner],
  );
  return { week: review.week, winners: ordered };
}

export async function setCompetition(owner: string, input: { prizes: string; sponsor: string; nextWeek: boolean }, now = Date.now()): Promise<void> {
  await initializeEngagementStore();
  const week = lagosWeek(input.nextWeek ? lagosWeek(now).endMs + 1000 : now);
  await database.query(
    `INSERT INTO competition_weeks (week, prizes, sponsor, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (week) DO UPDATE SET prizes = EXCLUDED.prizes, sponsor = EXCLUDED.sponsor, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [week.key, input.prizes.trim().slice(0, 300) || null, input.sponsor.trim().slice(0, 80) || null, owner],
  );
}

// ---------------------------------------------------------------- practice mode

async function practiceRows(wallet: string) {
  const picks = await database.query<{ market_id: string; yes: boolean; amount: number; odds_pct: number; created_at: Date }>(
    "SELECT market_id::text, yes, amount, odds_pct, created_at FROM practice_picks WHERE wallet = $1 AND manager = $2 ORDER BY created_at DESC",
    [wallet, currentManager()],
  );
  const topUps = await database.query<{ total: string | null; last: Date | null }>(
    "SELECT COALESCE(SUM(amount), 0)::text AS total, MAX(created_at) AS last FROM practice_top_ups WHERE wallet = $1", [wallet]);
  const markets = await marketsWithStakes(picks.rows.map((row) => row.market_id));
  const rows = picks.rows.map((row) => {
    const market = markets.get(row.market_id);
    const outcome = market?.outcome ?? null;
    return {
      marketId: row.market_id, question: market?.question ?? `Market #${row.market_id}`, side: row.yes ? "YES" : "NO",
      amount: row.amount, oddsPercent: row.odds_pct, outcome, payout: practicePayout(row.amount, row.odds_pct, row.yes, outcome),
      createdAt: new Date(row.created_at).toISOString(),
    };
  });
  return { rows, topUps: Number(topUps.rows[0]?.total ?? 0), lastTopUp: topUps.rows[0]?.last ?? null };
}

export async function practiceSummary(wallet: string) {
  await initializeEngagementStore();
  const { rows, topUps, lastTopUp } = await practiceRows(wallet);
  const balance = practiceBalance(rows, topUps);
  const settled = rows.filter((row) => row.outcome === 1 || row.outcome === 2);
  return {
    balance,
    picks: rows.length,
    settled: settled.length,
    wins: settled.filter((row) => (row.payout ?? 0) > 0).length,
    canTopUp: balance < PRACTICE_RESET_BELOW && (!lastTopUp || Date.now() - new Date(lastTopUp).getTime() > 24 * 3_600_000),
    recent: rows.slice(0, 20),
  };
}

/** A practice pick on an open market: one pick per market, up to 500 points, odds from the crowd right now. */
export async function placePracticePick(wallet: string, marketId: string, yes: boolean, amount: number) {
  await initializeEngagementStore();
  if (!Number.isInteger(amount) || amount < 1 || amount > PRACTICE_MAX_PICK) throw new Error(`Pick between 1 and ${PRACTICE_MAX_PICK} practice points.`);
  const market = (await marketsWithStakes([marketId])).get(marketId);
  if (!market) throw new Error("Market not found.");
  if (new Date(market.closes_at).getTime() <= Date.now() || market.outcome !== null) throw new Error("This market has closed.");
  const summary = await practiceSummary(wallet);
  if (amount > summary.balance) throw new Error(`You have ${summary.balance} practice points.`);
  const share = yesPercent(BigInt(market.yes_total), BigInt(market.no_total));
  const odds = practiceOdds(yes ? share : 100 - share);
  const inserted = await database.query(
    "INSERT INTO practice_picks (wallet, manager, market_id, yes, amount, odds_pct) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
    [wallet, currentManager(), marketId, yes, amount, odds],
  );
  if ((inserted.rowCount ?? 0) === 0) throw new Error("You already made a practice pick on this market.");
  return { odds, potentialPayout: Math.floor((amount * 100) / odds) };
}

/** Once a day, a wallet under 100 practice points can top back up to 1,000. */
export async function topUpPractice(wallet: string): Promise<number> {
  const summary = await practiceSummary(wallet);
  if (!summary.canTopUp) throw new Error(`Top-ups are for balances under ${PRACTICE_RESET_BELOW} points, once a day.`);
  const amount = PRACTICE_START - summary.balance;
  await database.query("INSERT INTO practice_top_ups (wallet, amount) VALUES ($1, $2)", [wallet, amount]);
  return PRACTICE_START;
}
