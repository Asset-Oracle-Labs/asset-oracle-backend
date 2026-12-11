import { database } from "../config/database.js";

/**
 * Owner's request (11 Dec 2026): the markets people engage with most come first on the site. This gives the site the
 * engagement it cannot read from the chain itself: how many stakes each market has had, how many in the last 24
 * hours, when the last one was, and how many visible comments it has. People and pool size the site reads on-chain.
 * Read-only and public: the same stakes are on-chain, and comments are public.
 */
export type MarketActivity = {
  stakes: number;
  stakes24h: number;
  lastStakeAt: string | null;
  comments: number;
};

type StakeRow = { market_id: string; stakes: string; stakes_24h: string; last_stake_at: Date | string | null };
type CommentRow = { market_id: string; comments: string };

/** Pure: joins stake and comment counts into one entry per on-chain market id. */
export function activityFromRows(stakes: readonly StakeRow[], comments: readonly CommentRow[]): Record<string, MarketActivity> {
  const out: Record<string, MarketActivity> = {};
  const entry = (id: string) => (out[id] ??= { stakes: 0, stakes24h: 0, lastStakeAt: null, comments: 0 });
  for (const row of stakes) {
    const item = entry(String(row.market_id));
    item.stakes = Number(row.stakes) || 0;
    item.stakes24h = Number(row.stakes_24h) || 0;
    item.lastStakeAt = row.last_stake_at ? new Date(row.last_stake_at).toISOString() : null;
  }
  for (const row of comments) entry(String(row.market_id)).comments = Number(row.comments) || 0;
  return out;
}

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Record<string, MarketActivity> }>();

async function rows<T>(sql: string, params: unknown[]): Promise<T[]> {
  // A table that does not exist yet (stats indexer off, no comments ever) simply means no activity.
  try { return (await database.query(sql, params)).rows as T[]; } catch { return []; }
}

/**
 * Engagement per market on one chain's market manager, cached for a minute. Comments are kept only for this
 * deployment's own chain (they carry no chain id), so other chains count stakes alone.
 */
export async function getMarketActivity(chainId: number, manager: string, options: { withComments: boolean }, now = Date.now()): Promise<Record<string, MarketActivity>> {
  const key = `${chainId}:${manager.toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const since = new Date(now - 24 * 3_600_000);
  const [stakes, comments] = await Promise.all([
    rows<StakeRow>(
      `SELECT market_id::text AS market_id, COUNT(*)::text AS stakes,
              COUNT(*) FILTER (WHERE block_timestamp >= $3)::text AS stakes_24h, MAX(block_timestamp) AS last_stake_at
       FROM onchain_stats_events
       WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked'
       GROUP BY market_id`,
      [chainId, manager.toLowerCase(), since],
    ),
    !options.withComments ? Promise.resolve([] as CommentRow[]) : rows<CommentRow>(
      `SELECT market_id::text AS market_id, COUNT(*)::text AS comments
       FROM market_comments WHERE lower(manager) = $1 AND hidden = FALSE GROUP BY market_id`,
      [manager.toLowerCase()],
    ),
  ]);
  const value = activityFromRows(stakes, comments);
  cache.set(key, { at: now, value });
  return value;
}
