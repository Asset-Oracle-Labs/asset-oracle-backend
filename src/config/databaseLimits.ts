/**
 * How many database connections each process may hold, and what to do when the database's connection pooler is full.
 * Pure (no database), so it can be tested without one.
 *
 * Incident 15 Dec 2026 (testnet): the API, the bot supervisor and every bot job (each its own process) shared one
 * Supabase pooler in session mode, which admits at most `pool_size` clients (15) at once. Each process allowed up to
 * 10 connections and kept idle ones open for 10 seconds, so a few busy seconds filled the pooler and the next
 * connection failed with "(EMAXCONNSESSION) max clients reached in session mode". The Quick Rounds job then couldn't
 * note its own BTC price and its watch reported the bot's own transaction as someone else's.
 *
 * Now: the API defaults to 5 connections, the supervisor to 2 and each bot job to 3, idle job connections close after
 * 1 second, and a "pooler full" refusal is retried for a short while instead of failing at once. Session mode stays:
 * the bot's workers hold session-level advisory locks for a whole run, which the transaction pooler can't keep.
 */

/** Errors that mean "no free client slot right now": safe to retry, because no query ran. */
const POOLER_FULL = /EMAXCONNSESSION|EMAXCONN|max clients reached|too many clients|remaining connection slots are reserved/i;

export function isPoolerFullError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  // 53300 is PostgreSQL's too_many_connections.
  if (code === "53300") return true;
  return typeof message === "string" && POOLER_FULL.test(message);
}

function bounded(value: string | undefined, fallback: number, min: number, max: number): number {
  const text = value?.trim();
  const parsed = text ? Number(text) : Number.NaN;
  const wanted = Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
  return Math.min(max, Math.max(min, wanted));
}

export type PoolSettings = {
  /** Most connections this process opens at once. */
  max: number;
  /** An unused connection is closed after this long, which frees its pooler slot. */
  idleTimeoutMillis: number;
  /** How long to keep retrying when the pooler is full before giving up (0 turns retrying off). */
  fullRetryMs: number;
};

/**
 * This process's pool settings. DB_POOL_MAX (default 5, at most 10), DB_IDLE_TIMEOUT_MS (default 10 s) and
 * DB_FULL_RETRY_MS (default 15 s). The bot supervisor and its jobs set these for themselves (see botSchedule.ts).
 */
export function poolSettings(env: NodeJS.ProcessEnv): PoolSettings {
  return {
    max: bounded(env.DB_POOL_MAX, 5, 1, 10),
    idleTimeoutMillis: bounded(env.DB_IDLE_TIMEOUT_MS, 10_000, 500, 60_000),
    fullRetryMs: bounded(env.DB_FULL_RETRY_MS, 15_000, 0, 60_000),
  };
}

/**
 * A bot job's own pool: BOT_JOB_DB_POOL_MAX (default 3). Never below 2, because a job holds one connection for its
 * advisory lock for the whole run and needs another for its work; 3 leaves room for a transaction that also reads.
 */
export function botJobPoolMax(env: NodeJS.ProcessEnv): number {
  return bounded(env.BOT_JOB_DB_POOL_MAX, 3, 2, 10);
}

/** A bot job's idle timeout: BOT_JOB_DB_IDLE_TIMEOUT_MS (default 1 s), so a finished step gives its slot back at once. */
export function botJobIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  return bounded(env.BOT_JOB_DB_IDLE_TIMEOUT_MS, 1_000, 500, 60_000);
}

/** The supervisor's own pool (it only records job runs and sends alerts): BOT_SUPERVISOR_DB_POOL_MAX (default 2). */
export function supervisorPoolMax(env: NodeJS.ProcessEnv): number {
  return bounded(env.BOT_SUPERVISOR_DB_POOL_MAX, 2, 1, 10);
}

/** The wait before retry number `attempt` (0-based): 250 ms doubling to at most 2 s, with jitter so processes spread out. */
export function fullRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(2_000, 250 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.5 + random() * 0.5));
}

/**
 * Runs `connect` and, while the pooler answers "full", tries again with a growing wait until `budgetMs` has passed.
 * Any other error, or a full pooler after the budget, is passed on unchanged.
 */
export async function retryWhilePoolerFull<T>(
  connect: () => Promise<T>,
  options: {
    budgetMs: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    random?: () => number;
    /** True once the pool is shutting down: stop retrying. */
    stopped?: () => boolean;
  },
): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await connect();
    } catch (error) {
      if (!isPoolerFullError(error) || options.stopped?.()) throw error;
      const wait = fullRetryDelayMs(attempt, options.random);
      if (now() + wait > deadline) throw error;
      await sleep(wait);
    }
  }
}
