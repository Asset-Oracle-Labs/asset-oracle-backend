import { database } from "../config/database.js";

/**
 * Daily clean-up of old working records, so a small (free) database never fills up.
 *
 * Deleted after DB_RETENTION_DAYS (testnet default 15; mainnet keeps everything unless the setting is given):
 * - evidence snapshots, except the newest one for each market and any a validator reviewed;
 * - archived resolution recommendations;
 * - the Telegram alert log;
 * - generator candidates that were already handled (still-pending ones are kept, and so is each one whose market
 *   is still open: the generator reads them to open only one market per
 *   market type, so deleting a year-end market's record after 15 days let it open a second copy, 28 Dec 2026);
 * - data-feed attempt records.
 * Separately, the Asset Chain copy always goes after 10 days (see CHAIN_COPY_STEPS below).
 * Never touched: markets and proposals, stakes and on-chain records, API keys, referrals, Telegram connections,
 * validator notes and votes.
 */
export function retentionDays(env: NodeJS.ProcessEnv, network: "testnet" | "mainnet"): number {
  const raw = env.DB_RETENTION_DAYS?.trim();
  if (!raw) return network === "testnet" ? 15 : 0;
  const days = Math.trunc(Number(raw));
  // 0 (or anything invalid) switches the clean-up off; it never runs for less than 7 days.
  return Number.isFinite(days) && days > 0 ? Math.max(7, days) : 0;
}

type Step = { table: string; sql: string };

const BATCH = 2_000;
const MAX_BATCHES = 50;

export const RETENTION_STEPS: Step[] = [
  {
    table: "market_data_evidence",
    sql: `DELETE FROM market_data_evidence WHERE id IN (
      SELECT e.id FROM market_data_evidence e
      WHERE e.retrieved_at < NOW() - make_interval(days => $1)
        AND NOT EXISTS (SELECT 1 FROM market_data_evidence_reviews r WHERE r.evidence_id = e.id)
        AND EXISTS (SELECT 1 FROM market_data_evidence n WHERE n.proposal_id = e.proposal_id AND n.retrieved_at > e.retrieved_at)
      LIMIT ${BATCH})`,
  },
  {
    table: "market_resolution_recommendation_history",
    sql: `DELETE FROM market_resolution_recommendation_history WHERE ctid IN (
      SELECT ctid FROM market_resolution_recommendation_history WHERE archived_at < NOW() - make_interval(days => $1) LIMIT ${BATCH})`,
  },
  {
    table: "notification_log",
    sql: `DELETE FROM notification_log WHERE ctid IN (
      SELECT ctid FROM notification_log WHERE sent_at < NOW() - make_interval(days => $1) LIMIT ${BATCH})`,
  },
  {
    table: "market_generation_candidates",
    sql: `DELETE FROM market_generation_candidates WHERE id IN (
      SELECT id FROM market_generation_candidates
      WHERE status <> 'PENDING_REVIEW' AND created_at < NOW() - make_interval(days => $1)
        AND (proposal->>'closesAt' IS NULL OR (proposal->>'closesAt')::timestamptz < NOW())
      LIMIT ${BATCH})`,
  },
  {
    table: "data_feed_attempts",
    sql: `DELETE FROM data_feed_attempts WHERE ctid IN (
      SELECT ctid FROM data_feed_attempts WHERE last_attempt_at < NOW() - make_interval(days => $1) LIMIT ${BATCH})`,
  },
];

/**
 * The indexer's copy of Asset Chain (blocks, transactions, logs, transfers and the wallets seen in them) is kept
 * for 10 days only, on every network, whatever DB_RETENTION_DAYS says. Nothing on the website reads it.
 *
 * A block's age is its time on the chain. For each chain the cut-off is the newest block older than 10 days;
 * rows at or below it go. That one boundary block row is kept so the cut-off is still known if a table needs
 * more than one day to catch up; the next day's cut-off is higher and takes it. The indexer's cursor is never
 * touched, so it carries on from where it was and does not fetch deleted blocks again. A wallet goes once the
 * last block it was seen in is past the cut-off. Blocks go last because the cut-off is read from them.
 */
export const CHAIN_COPY_DAYS = 10;

const CHAIN_CUTOFF = `(SELECT chain_id, MAX(block_number) AS cutoff FROM asset_chain_blocks
      WHERE block_timestamp < NOW() - make_interval(days => $1) GROUP BY chain_id)`;

function chainCopyStep(table: string, column: string, compare: "<=" | "<"): Step {
  return {
    table,
    sql: `DELETE FROM ${table} WHERE ctid IN (
      SELECT t.ctid FROM ${table} t JOIN ${CHAIN_CUTOFF} c ON c.chain_id = t.chain_id
      WHERE t.${column} ${compare} c.cutoff LIMIT ${BATCH})`,
  };
}

export const CHAIN_COPY_STEPS: Step[] = [
  chainCopyStep("asset_chain_transfers", "block_number", "<="),
  chainCopyStep("asset_chain_logs", "block_number", "<="),
  chainCopyStep("asset_chain_transactions", "block_number", "<="),
  chainCopyStep("asset_chain_wallets", "last_seen_block", "<="),
  chainCopyStep("asset_chain_blocks", "block_number", "<"),
];

type Db = { query: (sql: string, values?: unknown[]) => Promise<{ rowCount?: number | null }> };

/** Runs every step in small batches. A missing table or a failing step is skipped; the others still run. */
export async function runRetention(days: number, db: Db = database): Promise<Record<string, number>> {
  if (days <= 0) return {};
  return runSteps(RETENTION_STEPS, days, db);
}

/** Deletes the Asset Chain copy older than 10 days. Runs on both networks; harmless where the indexer is off. */
export async function runChainCopyRetention(db: Db = database): Promise<Record<string, number>> {
  const exists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'asset_chain_blocks' AND relkind = 'r'");
  if (!exists.rowCount) return {};
  return runSteps(CHAIN_COPY_STEPS, CHAIN_COPY_DAYS, db);
}

async function runSteps(steps: Step[], days: number, db: Db): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {};
  for (const step of steps) {
    let total = 0;
    try {
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        const result = await db.query(step.sql, [days]);
        const count = result.rowCount ?? 0;
        total += count;
        if (count < BATCH) break;
      }
    } catch (error) {
      console.warn(`Clean-up skipped ${step.table}:`, error instanceof Error ? error.message : "Unknown error");
    }
    deleted[step.table] = total;
  }
  return deleted;
}
