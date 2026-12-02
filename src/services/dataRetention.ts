import { database } from "../config/database.js";

/**
 * Daily clean-up of old working records, so a small (free) database never fills up.
 *
 * Deleted after DB_RETENTION_DAYS (testnet default 15; mainnet keeps everything unless the setting is given):
 * - evidence snapshots, except the newest one for each market and any a validator reviewed;
 * - archived resolution recommendations;
 * - the Telegram alert log;
 * - generator candidates that were already handled (still-pending ones are kept);
 * - data-feed attempt records.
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
      WHERE status <> 'PENDING_REVIEW' AND created_at < NOW() - make_interval(days => $1) LIMIT ${BATCH})`,
  },
  {
    table: "data_feed_attempts",
    sql: `DELETE FROM data_feed_attempts WHERE ctid IN (
      SELECT ctid FROM data_feed_attempts WHERE last_attempt_at < NOW() - make_interval(days => $1) LIMIT ${BATCH})`,
  },
];

type Db = { query: (sql: string, values?: unknown[]) => Promise<{ rowCount?: number | null }> };

/** Runs every step in small batches. A missing table or a failing step is skipped; the others still run. */
export async function runRetention(days: number, db: Db = database): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {};
  if (days <= 0) return deleted;
  for (const step of RETENTION_STEPS) {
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
