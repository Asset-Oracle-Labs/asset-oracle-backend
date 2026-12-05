import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";

/**
 * Milestone 4 public status page: is the server up, is the bot working, when did the last market settle and the
 * last validator vote. Only safe, public facts: no error messages, wallets, keys or internal reasons.
 */

const STARTED_AT = new Date();

/** How old a bot job's last success may be before the job counts as late (the job runs every 10–30 minutes). */
export const BOT_LATE_AFTER_MS = 45 * 60_000;

export type PublicStatus = {
  network: string;
  checkedAt: string;
  server: { ok: boolean; upSince: string; uptimeSeconds: number; database: boolean };
  bot: { ok: boolean | null; lastActivityAt: string | null; jobs: Array<{ job: string; ok: boolean; lastSuccessAt: string | null; late: boolean }> };
  chain: { indexerUpdatedAt: string | null; lastSettledAt: string | null; lastSettledTx: string | null; lastVoteAt: string | null; lastVoteTx: string | null };
};

/** Pure: a job is late when it has never succeeded or its last success is older than the limit. */
export function jobLate(lastSuccessAt: Date | null, now: number, limitMs = BOT_LATE_AFTER_MS): boolean {
  return !lastSuccessAt || now - lastSuccessAt.getTime() > limitMs;
}

/** Pure: the bot is fine when every job's last run succeeded and none is late; null before any job has run. */
export function botOk(jobs: ReadonlyArray<{ ok: boolean; late: boolean }>): boolean | null {
  if (!jobs.length) return null;
  return jobs.every((job) => job.ok && !job.late);
}

async function rows<T>(sql: string, params: unknown[] = []): Promise<T[] | null> {
  try { return (await database.query(sql, params)).rows as T[]; } catch { return null; }
}

/** Public names for the bot's jobs, and how long each may go without a success before it counts as late. */
const PUBLIC_JOBS: Record<string, { name: string; lateAfterMs: number }> = {
  lifecycle: { name: "Closing and settling markets", lateAfterMs: BOT_LATE_AFTER_MS },
  resolution: { name: "Preparing results", lateAfterMs: BOT_LATE_AFTER_MS },
  evidence: { name: "Collecting evidence", lateAfterMs: BOT_LATE_AFTER_MS },
  verify: { name: "Asset Oracle Verify questions", lateAfterMs: BOT_LATE_AFTER_MS },
  telegram: { name: "Telegram alerts", lateAfterMs: BOT_LATE_AFTER_MS },
  data: { name: "Data feeds", lateAfterMs: 3 * 3_600_000 },
  "quick-rounds": { name: "Quick Rounds prices", lateAfterMs: BOT_LATE_AFTER_MS },
  generator: { name: "Creating new markets (each morning)", lateAfterMs: 26 * 3_600_000 },
};

export async function getPublicStatus(now = Date.now()): Promise<PublicStatus> {
  const ping = await rows<{ ok: number }>("SELECT 1 AS ok");
  const jobs = (await rows<{ job: string; last_ok: boolean; last_success_at: Date | null; last_finished_at: Date }>(
    "SELECT job, last_ok, last_success_at, last_finished_at FROM bot_job_runs WHERE network = $1 ORDER BY job",
    [NETWORK.name],
  )) ?? [];
  const shown = jobs.filter((job) => PUBLIC_JOBS[job.job]).map((job) => ({
    job: PUBLIC_JOBS[job.job].name,
    ok: job.last_ok,
    lastSuccessAt: job.last_success_at ? new Date(job.last_success_at).toISOString() : null,
    late: jobLate(job.last_success_at ? new Date(job.last_success_at) : null, now, PUBLIC_JOBS[job.job].lateAfterMs),
  }));
  const lastActivity = jobs.reduce<Date | null>((latest, job) => (!latest || job.last_finished_at > latest ? job.last_finished_at : latest), null);
  const latest = async (eventName: string) => (await rows<{ block_timestamp: Date; tx_hash: string }>(
    "SELECT block_timestamp, tx_hash FROM onchain_stats_events WHERE chain_id = $1 AND event_name = $2 ORDER BY block_number DESC, log_index DESC LIMIT 1",
    [NETWORK.chainId, eventName],
  ))?.[0] ?? null;
  const [settled, vote, cursor] = await Promise.all([
    latest("MarketFinalized"),
    latest("VoteSubmitted"),
    rows<{ updated_at: Date }>("SELECT MAX(updated_at) AS updated_at FROM onchain_stats_cursors WHERE chain_id = $1", [NETWORK.chainId]),
  ]);
  return {
    network: NETWORK.label,
    checkedAt: new Date(now).toISOString(),
    server: { ok: Boolean(ping), upSince: STARTED_AT.toISOString(), uptimeSeconds: Math.round(process.uptime()), database: Boolean(ping) },
    bot: { ok: botOk(shown), lastActivityAt: lastActivity ? new Date(lastActivity).toISOString() : null, jobs: shown },
    chain: {
      indexerUpdatedAt: cursor?.[0]?.updated_at ? new Date(cursor[0].updated_at).toISOString() : null,
      lastSettledAt: settled ? new Date(settled.block_timestamp).toISOString() : null,
      lastSettledTx: settled?.tx_hash ?? null,
      lastVoteAt: vote ? new Date(vote.block_timestamp).toISOString() : null,
      lastVoteTx: vote?.tx_hash ?? null,
    },
  };
}
