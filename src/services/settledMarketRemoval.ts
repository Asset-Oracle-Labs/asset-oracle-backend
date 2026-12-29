import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { currentManager, finalResult, initializeOddsHistoryStore, readManyPools, type MarketPools } from "./crowdOdds.js";

/**
 * Settled markets leave the site 7 days after they are decided (owner, 29 Dec 2026; was 30.
 * SETTLED_MARKET_RETENTION_DAYS; 0 = off, never under 7). Users are told on the card and in the docs. Before a market's rows go, a tiny summary is kept in
 * `market_outcome_summaries` (question, result, dates, final pools, the evidence used) so /v1/outcomes still has it.
 *
 * Removed with the market: its proposal row and, through ON DELETE CASCADE, its evidence, recommendations and
 * publish attempts; its hourly odds history. Kept: the blockchain record, positions and claims (the portfolio
 * reads them from the chain), validator votes and figures, points, payment records. Markets someone paid to
 * create are skipped, because their payment record points at the proposal.
 * Disputed or in-arbitration markets are not final, so their clock has not started.
 */
export function settledRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SETTLED_MARKET_RETENTION_DAYS?.trim();
  if (!raw) return 7;
  const days = Math.trunc(Number(raw));
  return Number.isFinite(days) && days > 0 ? Math.max(7, days) : 0;
}

const DAY_MS = 86_400_000;

/** Pure: when a final market was decided — the contract's resolvedAt, or its close time for refunds and cancellations. */
export function decidedAt(pools: Pick<MarketPools, "resolvedAt">, closesAt: Date): number {
  return pools.resolvedAt ?? closesAt.getTime();
}

/** Pure: whether a market is final and was decided more than `days` ago. */
export function isRemovable(pools: MarketPools | null, closesAt: Date, days: number, now = Date.now()): boolean {
  if (!pools || days <= 0 || !finalResult(pools)) return false;
  return decidedAt(pools, closesAt) <= now - days * DAY_MS;
}

type Db = { query: <T = unknown>(sql: string, values?: unknown[]) => Promise<{ rows: T[]; rowCount?: number | null }> };

let ready: Promise<void> | null = null;
export function initializeOutcomeSummaryStore(db: Db = database): Promise<void> {
  ready ??= (async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS market_outcome_summaries (
        chain_id INTEGER NOT NULL,
        manager_address TEXT NOT NULL,
        market_id TEXT NOT NULL,
        question TEXT NOT NULL,
        category TEXT NOT NULL,
        closes_at TIMESTAMPTZ NOT NULL,
        settled_at TIMESTAMPTZ,
        result TEXT NOT NULL,
        yes_pool NUMERIC NOT NULL,
        no_pool NUMERIC NOT NULL,
        total_staked NUMERIC NOT NULL,
        evidence JSONB,
        removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (chain_id, manager_address, market_id)
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS market_outcome_summaries_closes_idx ON market_outcome_summaries (closes_at DESC)");
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

type Candidate = { id: string; onchain_market_id: string; question: string; category: string; closesAt: Date };

const MAX_PER_RUN = 200;

/** Removes settled markets older than `days`; returns how many went. Safe to run daily; each market is one transaction. */
export async function removeSettledMarkets(days: number, db: Db = database, readPools = readManyPools): Promise<number> {
  const manager = currentManager();
  if (days <= 0 || !manager) return 0;
  await initializeOutcomeSummaryStore(db);
  if (db === database) await initializeOddsHistoryStore();
  const candidates = await db.query<Candidate>(
    `SELECT p.id, p.onchain_market_id, p.question, p.category, p."closesAt" FROM market_proposals p
     WHERE p.status = 'APPROVED' AND p.onchain_chain_id = ${NETWORK.chainId}
       AND lower(p.onchain_manager_address) = $1 AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p."closesAt" < NOW() - make_interval(days => $2)
       AND NOT EXISTS (SELECT 1 FROM paid_market_submissions s WHERE s.proposal_id = p.id)
     ORDER BY p."closesAt" ASC LIMIT ${MAX_PER_RUN}`,
    [manager.toLowerCase(), days],
  );
  if (candidates.rows.length === 0) return 0;
  const pools = await readPools(manager, candidates.rows.map((row) => row.onchain_market_id));
  let removed = 0;
  for (const row of candidates.rows) {
    const market = pools.get(row.onchain_market_id) ?? null;
    const closesAt = new Date(row.closesAt);
    if (!market || !isRemovable(market, closesAt, days)) continue;
    try {
      // One statement, so the summary, the odds history and the market go together or not at all.
      const result = await db.query(
        `WITH summary AS (
           INSERT INTO market_outcome_summaries (chain_id, manager_address, market_id, question, category, closes_at, settled_at, result, yes_pool, no_pool, total_staked, evidence)
           SELECT ${NETWORK.chainId}, lower($1), $2, p.question, p.category, p."closesAt", $4, $5, $6, $7, $8,
             (SELECT jsonb_build_object('provider', r.provider, 'sourceUrl', r.source_url, 'observedValue', r.observed_value,
                'retrievedAt', r.retrieved_at, 'evidenceHash', r.evidence_hash)
              FROM market_resolution_recommendations r WHERE r.proposal_id = p.id LIMIT 1)
           FROM market_proposals p WHERE p.id = $3
           ON CONFLICT DO NOTHING
         ), odds AS (
           DELETE FROM market_odds_history WHERE chain_id = ${NETWORK.chainId} AND manager_address = lower($1) AND market_id = $2
         )
         DELETE FROM market_proposals WHERE id = $3`,
        [manager, row.onchain_market_id, row.id, market.resolvedAt ? new Date(market.resolvedAt) : null, finalResult(market),
          market.yes.toString(), market.no.toString(), market.total.toString()],
      );
      removed += result.rowCount ?? 0;
    } catch (error) {
      console.warn(`Settled-market removal skipped market ${row.onchain_market_id}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return removed;
}

export type OutcomeSummary = {
  id: string; question: string; category: string; closedAt: string; settledAt: string | null; result: string;
  crowd: { probabilityYes: number | null; yesPool: string; noPool: string; totalStaked: string };
  evidence: unknown;
};

/** Summaries of removed markets closed since `since`, newest first, for /v1/outcomes. */
export async function listOutcomeSummaries(manager: string, since: Date, limit: number, db: Db = database): Promise<OutcomeSummary[]> {
  await initializeOutcomeSummaryStore(db);
  const rows = await db.query<{ market_id: string; question: string; category: string; closes_at: Date; settled_at: Date | null; result: string; yes_pool: string; no_pool: string; total_staked: string; evidence: unknown }>(
    `SELECT market_id, question, category, closes_at, settled_at, result, yes_pool::text, no_pool::text, total_staked::text, evidence
     FROM market_outcome_summaries WHERE chain_id = ${NETWORK.chainId} AND manager_address = lower($1) AND closes_at >= $2
     ORDER BY closes_at DESC LIMIT $3`,
    [manager, since, limit],
  );
  return rows.rows.map((row) => {
    const yes = BigInt(row.yes_pool.split(".")[0]);
    const no = BigInt(row.no_pool.split(".")[0]);
    const total = yes + no;
    return {
      id: row.market_id, question: row.question, category: row.category,
      closedAt: new Date(row.closes_at).toISOString(), settledAt: row.settled_at ? new Date(row.settled_at).toISOString() : null,
      result: row.result,
      crowd: { probabilityYes: total > 0n ? Number((yes * 10_000n) / total) / 10_000 : null, yesPool: yes.toString(), noPool: no.toString(), totalStaked: row.total_staked.split(".")[0] },
      evidence: row.evidence ?? null,
    };
  });
}
