import { createPublicClient, formatEther, http, isAddress, type Address } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { gasReserveAddress, readWalletGas, type WalletGas } from "./opsMonitor.js";

/**
 * Owner health page: what the bot did last, which data providers are paused, what is waiting for people,
 * and the bot wallet's gas. Everything is read-only.
 */

let jobTableReady: Promise<void> | null = null;

function ensureJobTable(): Promise<void> {
  jobTableReady ??= database.query(`
    CREATE TABLE IF NOT EXISTS bot_job_runs (
      network TEXT NOT NULL,
      job TEXT NOT NULL,
      last_started_at TIMESTAMPTZ NOT NULL,
      last_finished_at TIMESTAMPTZ NOT NULL,
      last_ok BOOLEAN NOT NULL,
      last_reason TEXT,
      last_success_at TIMESTAMPTZ,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (network, job)
    )`).then(() => undefined).catch((error) => {
    jobTableReady = null;
    throw error;
  });
  return jobTableReady;
}

/** Called by the bot after every run. Never throws: the health page must not stop the bot. */
export async function recordJobRun(job: string, startedAt: Date, ok: boolean, reason?: string): Promise<void> {
  try {
    await ensureJobTable();
    await database.query(
      `INSERT INTO bot_job_runs (network, job, last_started_at, last_finished_at, last_ok, last_reason, last_success_at, consecutive_failures)
       VALUES ($1, $2, $3, NOW(), $4, $5, CASE WHEN $4 THEN NOW() ELSE NULL END, CASE WHEN $4 THEN 0 ELSE 1 END)
       ON CONFLICT (network, job) DO UPDATE SET
         last_started_at = EXCLUDED.last_started_at,
         last_finished_at = NOW(),
         last_ok = EXCLUDED.last_ok,
         last_reason = EXCLUDED.last_reason,
         last_success_at = CASE WHEN EXCLUDED.last_ok THEN NOW() ELSE bot_job_runs.last_success_at END,
         consecutive_failures = CASE WHEN EXCLUDED.last_ok THEN 0 ELSE bot_job_runs.consecutive_failures + 1 END`,
      [NETWORK.name, job, startedAt, ok, ok ? null : (reason ?? "failed").slice(0, 200)],
    );
  } catch (error) {
    console.warn("Could not record the bot run for the health page:", error instanceof Error ? error.message : "unknown error");
  }
}

export type JobRow = {
  job: string; lastStartedAt: string; lastFinishedAt: string; lastOk: boolean; lastReason: string | null;
  lastSuccessAt: string | null; consecutiveFailures: number;
};
export type OwnerHealth = {
  network: string;
  checkedAt: string;
  jobs: JobRow[];
  providers: { provider: string; pausedUntil: string; reason: string; active: boolean }[];
  queues: { pendingApproval: number; changesRequested: number; awaitingPublication: number; generatedCandidates: number };
  developerApi: { requestsToday: number; activeKeys: number; paidWallets: number };
  botWallet: { address: string | null; balanceRwa: string | null; lowGas: boolean | null };
  /** Every operating wallet's gas and how many days it lasts (Milestone 1 gas dashboard). */
  wallets: WalletGas[];
  /** Automatic top-ups: on only when the gas reserve key is set. */
  gasReserve: { enabled: boolean; address: string | null; balanceRwa: string | null; targetRwa: string; dailyCapRwa: string; lowRwa: string };
};

async function safeRows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  try {
    return (await database.query(sql, params)).rows as T[];
  } catch {
    return []; // A table that does not exist yet (feature never used) simply shows as empty.
  }
}

async function botWallet(): Promise<OwnerHealth["botWallet"]> {
  const raw = process.env.AUTOMATION_WALLET_ADDRESS?.trim();
  if (!raw || !isAddress(raw)) return { address: null, balanceRwa: null, lowGas: null };
  try {
    const client = createPublicClient({ transport: http(getRpcUrl(), { timeout: 8_000, retryCount: 1 }) });
    const wei = await client.getBalance({ address: raw as Address });
    const lowWei = BigInt(Math.round(Number(process.env.BOT_LOW_GAS_RWA || "0.5") * 1e6)) * 10n ** 12n;
    return { address: raw, balanceRwa: formatEther(wei), lowGas: wei < lowWei };
  } catch {
    return { address: raw, balanceRwa: null, lowGas: null };
  }
}

export async function getOwnerHealth(): Promise<OwnerHealth> {
  await ensureJobTable().catch(() => undefined);
  const [jobs, providers, queueRows, apiRows, paidRows, wallet, wallets, reserve] = await Promise.all([
    safeRows<{ job: string; last_started_at: Date; last_finished_at: Date; last_ok: boolean; last_reason: string | null; last_success_at: Date | null; consecutive_failures: number }>(
      `SELECT job, last_started_at, last_finished_at, last_ok, last_reason, last_success_at, consecutive_failures
         FROM bot_job_runs WHERE network = $1 ORDER BY job`, [NETWORK.name]),
    safeRows<{ provider: string; cooldown_until: Date; reason: string }>(
      `SELECT provider, cooldown_until, reason FROM market_data_provider_cooldowns
        WHERE cooldown_until > NOW() - INTERVAL '24 hours' ORDER BY cooldown_until DESC`),
    safeRows<{ pending: string; changes: string; awaiting: string }>(
      `SELECT COUNT(*) FILTER (WHERE status = 'PENDING_APPROVAL') AS pending,
              COUNT(*) FILTER (WHERE status = 'CHANGES_REQUESTED') AS changes,
              COUNT(*) FILTER (WHERE status = 'APPROVED' AND onchain_market_id IS NULL AND "closesAt" > NOW()) AS awaiting
         FROM market_proposals`),
    safeRows<{ requests: string; keys: string }>(
      `SELECT COALESCE((SELECT SUM(requests) FROM api_key_usage WHERE day = CURRENT_DATE), 0) AS requests,
              (SELECT COUNT(*) FROM api_keys WHERE revoked_at IS NULL) AS keys`),
    safeRows<{ wallets: string }>(`SELECT COUNT(DISTINCT wallet_address) AS wallets FROM api_plan_payments WHERE expires_at > NOW()`),
    botWallet(),
    readWalletGas().catch(() => [] as WalletGas[]),
    reserveStatus(),
  ]);
  const candidates = await safeRows<{ n: string }>(`SELECT COUNT(*) AS n FROM market_generation_candidates WHERE status = 'PENDING_REVIEW'`);
  const now = Date.now();
  return {
    network: NETWORK.name,
    checkedAt: new Date(now).toISOString(),
    jobs: jobs.map((row) => ({
      job: row.job,
      lastStartedAt: new Date(row.last_started_at).toISOString(),
      lastFinishedAt: new Date(row.last_finished_at).toISOString(),
      lastOk: row.last_ok,
      lastReason: row.last_reason,
      lastSuccessAt: row.last_success_at ? new Date(row.last_success_at).toISOString() : null,
      consecutiveFailures: Number(row.consecutive_failures),
    })),
    providers: providers.map((row) => ({
      provider: row.provider,
      pausedUntil: new Date(row.cooldown_until).toISOString(),
      reason: row.reason,
      active: new Date(row.cooldown_until).getTime() > now,
    })),
    queues: {
      pendingApproval: Number(queueRows[0]?.pending ?? 0),
      changesRequested: Number(queueRows[0]?.changes ?? 0),
      awaitingPublication: Number(queueRows[0]?.awaiting ?? 0),
      generatedCandidates: Number(candidates[0]?.n ?? 0),
    },
    developerApi: {
      requestsToday: Number(apiRows[0]?.requests ?? 0),
      activeKeys: Number(apiRows[0]?.keys ?? 0),
      paidWallets: Number(paidRows[0]?.wallets ?? 0),
    },
    botWallet: wallet,
    wallets,
    gasReserve: reserve,
  };
}

async function reserveStatus(): Promise<OwnerHealth["gasReserve"]> {
  const address = gasReserveAddress();
  const base = {
    enabled: Boolean(address),
    address,
    balanceRwa: null as string | null,
    targetRwa: process.env.GAS_TOPUP_TO_RWA?.trim() || "2",
    dailyCapRwa: process.env.GAS_TOPUP_DAILY_CAP_RWA?.trim() || "5",
    lowRwa: process.env.BOT_LOW_GAS_RWA?.trim() || "0.5",
  };
  if (!address) return base;
  try {
    const client = createPublicClient({ transport: http(getRpcUrl(), { timeout: 8_000, retryCount: 1 }) });
    return { ...base, balanceRwa: formatEther(await client.getBalance({ address })) };
  } catch {
    return base;
  }
}
