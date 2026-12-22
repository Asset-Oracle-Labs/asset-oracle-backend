import { database } from "../config/database.js";
import { SEASON_EXCLUDED_TYPES } from "./pointsStore.js";
import { referralExclusion, refreshKnownValidators } from "./referralEligibility.js";
import { withUsernames } from "./profileStore.js";

/**
 * The site's Leaderboard page (owner, 22 Dec 2026): points this week, this season or all time, optionally only the
 * points earned on one Home category's markets, with each wallet's points over the last 7 days and how many places it
 * moved since a week ago. Team wallets never appear (as on the other boards); the asking wallet gets its own row even
 * outside the top 100.
 */
export const BOARD_PERIODS = ["week", "season", "all"] as const;
export type BoardPeriod = (typeof BOARD_PERIODS)[number];
export const BOARD_CATEGORIES = ["all", "referral", "onchain", "crypto", "sports", "rwa", "economics", "weather"] as const;
export type BoardCategory = (typeof BOARD_CATEGORIES)[number];

/**
 * The Leaderboard's Referral and On-chain filters (owner, 22 Dec 2026): referral points sit under Referral, every other
 * point (predictions, streaks, Quick Rounds, votes, proposals and the rest) under On-chain, and All is both. A booster
 * (HOLDER_BOOST, AMBASSADOR_BOOST) goes with the points it boosted, read from its baseType.
 */
export const REFERRAL_POINT_TYPES = ["QUALIFIED_REFERRAL", "REFERRAL_SETTLED", "REFERRAL_REAL", "REFERRAL_TENTH", "JOIN_BONUS"] as const;
const REFERRAL_TYPE_LIST = REFERRAL_POINT_TYPES.map((type) => `'${type}'`).join(", ");
const KIND_EXPR = `COALESCE(e.metadata->>'baseType', e.event_type)`;
const KIND_SQL: Record<"referral" | "onchain", string> = {
  referral: `${KIND_EXPR} IN (${REFERRAL_TYPE_LIST})`,
  onchain: `${KIND_EXPR} NOT IN (${REFERRAL_TYPE_LIST})`,
};

/** Pure: whether a point event (its type and, for a booster, the type it boosted) counts toward a board category. */
export function countsToward(category: "all" | "referral" | "onchain", eventType: string, baseType?: string | null) {
  if (category === "all") return true;
  const isReferral = (REFERRAL_POINT_TYPES as readonly string[]).includes(baseType ?? eventType);
  return category === "referral" ? isReferral : !isReferral;
}

const DAY_MS = 86_400_000;
const LAGOS_OFFSET_MS = 3_600_000; // Lagos is UTC+1 all year.

export type BoardWindows = {
  /** Points from here count toward the board; null = all time. */
  start: Date | null;
  /** The board a week ago, for the arrows: points in [previousStart, previousEnd). */
  previousStart: Date | null;
  previousEnd: Date;
  /** The last 7 days. */
  weekAgo: Date;
};

/** Pure: the windows for a period. A week starts Monday 00:00 Lagos time; a season is the Lagos calendar month. */
export function boardWindows(period: BoardPeriod, now: number): BoardWindows {
  const weekAgo = new Date(now - 7 * DAY_MS);
  const lagos = new Date(now + LAGOS_OFFSET_MS);
  if (period === "week") {
    const daysSinceMonday = (lagos.getUTCDay() + 6) % 7;
    const start = Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate() - daysSinceMonday) - LAGOS_OFFSET_MS;
    // Last week's final board.
    return { start: new Date(start), previousStart: new Date(start - 7 * DAY_MS), previousEnd: new Date(start), weekAgo };
  }
  if (period === "season") {
    const start = Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), 1) - LAGOS_OFFSET_MS;
    return { start: new Date(start), previousStart: new Date(start), previousEnd: weekAgo, weekAgo };
  }
  return { start: null, previousStart: null, previousEnd: weekAgo, weekAgo };
}

/** SQL test on market_proposals `p` for each category; the same split as the site's Home categories. */
const CATEGORY_SQL: Record<Exclude<BoardCategory, "all" | "referral" | "onchain">, string> = {
  crypto: `p.category = 'Digital Assets'`,
  sports: `p.category = 'Sports'`,
  // Fintech (the stablecoin app markets) sits under RWA on the site.
  rwa: `(p.category = 'RWA' OR lower(p."resolutionRule"->>'sourceId') = 'afriflux')`,
  economics: `p.category = 'Economics'`,
  // Weather on the site: Open-Meteo (temperature, rain, wind, air, sea, rivers), NASA FIRMS wildfires and USGS earthquakes.
  weather: `(p.category = 'Regional' AND lower(p."resolutionRule"->>'sourceId') IN ('open-meteo', 'nasa-firms', 'usgs'))`,
};

export type BoardTotals = { wallet: string; total: number; previous: number; lastWeek: number };
export type BoardRow = { rank: number; wallet: string; total: number; lastWeek: number; move: number | null };

/**
 * Pure: rank the wallets (team wallets left out, highest first, ties by address) and say how many places each moved
 * since the previous board: positive is up, null when it had no points then.
 */
export function rankBoard(rows: readonly BoardTotals[], excluded: (wallet: string) => boolean): BoardRow[] {
  const eligible = rows.filter((row) => !excluded(row.wallet));
  const order = (key: "total" | "previous") => eligible.filter((row) => row[key] > 0)
    .sort((a, b) => b[key] - a[key] || a.wallet.localeCompare(b.wallet));
  const before = new Map(order("previous").map((row, index) => [row.wallet, index + 1]));
  return order("total").map((row, index) => {
    const previousRank = before.get(row.wallet);
    return { rank: index + 1, wallet: row.wallet, total: row.total, lastWeek: row.lastWeek, move: previousRank === undefined ? null : previousRank - (index + 1) };
  });
}

export async function pointsBoard(period: BoardPeriod, category: BoardCategory, wallet?: string, now = Date.now()) {
  await refreshKnownValidators();
  const windows = boardWindows(period, now);
  const managerExpr = `lower(COALESCE(e.metadata->>'manager', e.metadata->>'managerAddress', NULLIF(split_part(e.metadata->>'baseKey', ':', 2), '')))`;
  const marketExpr = `COALESCE(e.metadata->>'marketId', NULLIF(split_part(e.metadata->>'baseKey', ':', 3), ''))`;
  const filters: string[] = [];
  if (category === "referral" || category === "onchain") {
    filters.push(KIND_SQL[category]);
  } else if (category !== "all") {
    filters.push(`EXISTS (SELECT 1 FROM market_proposals p WHERE p.onchain_market_id = ${marketExpr}
                  AND lower(p.onchain_manager_address) = ${managerExpr} AND ${CATEGORY_SQL[category]})`);
  }
  if (period === "season") filters.push(`e.event_type NOT IN (${SEASON_EXCLUDED_TYPES.map((type) => `'${type}'`).join(", ")})`);
  const result = await database.query<{ wallet: string; total: string | null; previous: string | null; last_week: string | null }>(
    `SELECT lower(e.wallet_address::text) AS wallet,
            SUM(e.points) FILTER (WHERE $1::timestamptz IS NULL OR e.created_at >= $1)::text AS total,
            SUM(e.points) FILTER (WHERE ($2::timestamptz IS NULL OR e.created_at >= $2) AND e.created_at < $3)::text AS previous,
            SUM(e.points) FILTER (WHERE e.created_at >= $4)::text AS last_week
       FROM leaderboard_point_events e
      ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
      GROUP BY lower(e.wallet_address::text)`,
    [windows.start, windows.previousStart, windows.previousEnd, windows.weekAgo],
  );
  const ranked = rankBoard(result.rows.map((row) => ({
    wallet: row.wallet, total: Number(row.total ?? 0), previous: Number(row.previous ?? 0), lastWeek: Number(row.last_week ?? 0),
  })), (address) => referralExclusion(address) !== null);
  const me = wallet?.trim().toLowerCase();
  const mine = me ? ranked.find((row) => row.wallet === me) ?? null : null;
  const [rows, you] = await Promise.all([withUsernames(ranked.slice(0, 100)), mine ? withUsernames([mine]).then((list) => list[0]) : Promise.resolve(null)]);
  return { period, category, weekStartsAt: boardWindows("week", now).start?.toISOString() ?? null, leaderboard: rows, you };
}
