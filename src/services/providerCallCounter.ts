import { basename } from "node:path";
import { NETWORK } from "../config/network.js";

/**
 * A daily count of the requests sent to a provider with our key (owner, 24 Dec 2026: CoinGecko said 80% of the
 * month's free credits were used). Every request sent to CoinGecko adds one to today's row (UTC day, network,
 * provider, caller), so the owner can see which part of the app spends the credits:
 *   SELECT day, network, caller, calls FROM provider_call_counts WHERE provider = 'coingecko' ORDER BY day DESC, calls DESC;
 * A count that cannot be saved is skipped: counting must never stop a request or a market.
 */

/** Pure: the UTC day of a moment, as YYYY-MM-DD. */
export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

/** Pure: which program sent the request (the worker's file name, or "server"), so callers can be told apart. */
export function processName(argv: readonly string[] = process.argv): string {
  const script = argv[1] ? basename(argv[1]).replace(/\.(js|ts|mjs|cjs)$/, "") : "";
  if (!script || /^(server|serverWithBot|apiServer)$/.test(script)) return "server";
  return script.slice(0, 60);
}

let tableReady: Promise<boolean> | null = null;

async function db() {
  // Loaded here, so the pure helpers (and the modules that import this one) can be tested without a database.
  const { database } = await import("../config/database.js");
  return database;
}

function ensureTable(): Promise<boolean> {
  tableReady ??= (async () => {
    const database = await db();
    await database.query(`
      CREATE TABLE IF NOT EXISTS provider_call_counts (
        day DATE NOT NULL,
        network TEXT NOT NULL,
        provider TEXT NOT NULL,
        caller TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (day, network, provider, caller)
      )`);
    return true;
  })().catch(() => {
    tableReady = null;
    return false;
  });
  return tableReady;
}

/** Adds one request to today's count. Never throws and never waits on the request it counts. */
export function countProviderCall(provider: string, kind: string): void {
  // Not under the test runner (node --test sets NODE_TEST_CONTEXT): tests mock fetch and have no database.
  if (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test" || process.env.PROVIDER_CALL_COUNTS === "off") return;
  const caller = `${processName()}:${kind}`.slice(0, 120);
  const write = (async () => {
    if (!await ensureTable()) return;
    const database = await db();
    await database.query(
      `INSERT INTO provider_call_counts (day, network, provider, caller, calls) VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (day, network, provider, caller) DO UPDATE SET calls = provider_call_counts.calls + 1, updated_at = NOW()`,
      [utcDay(), NETWORK.name, provider, caller],
    );
  })().catch(() => undefined);
  pending.add(write);
  void write.finally(() => pending.delete(write));
}

const pending = new Set<Promise<unknown>>();

/** Waits for the counts still being saved, so a worker can close its database connection without losing them. */
export async function flushProviderCallCounts(): Promise<void> {
  await Promise.allSettled([...pending]);
}

/** Today's requests to a provider on this network, by caller, most first (empty when nothing is recorded yet). */
export async function providerCallsToday(provider: string): Promise<Array<{ caller: string; calls: number }>> {
  try {
    if (!await ensureTable()) return [];
    const database = await db();
    const result = await database.query<{ caller: string; calls: number }>(
      `SELECT caller, calls FROM provider_call_counts WHERE day = $1 AND network = $2 AND provider = $3 ORDER BY calls DESC`,
      [utcDay(), NETWORK.name, provider],
    );
    return result.rows.map((row) => ({ caller: row.caller, calls: Number(row.calls) }));
  } catch {
    return [];
  }
}

/** Pure: one log line with the day's total and the callers, e.g. "CoinGecko calls today (testnet): 42 (server:chart 20, ...)". */
export function describeCalls(label: string, rows: ReadonlyArray<{ caller: string; calls: number }>): string {
  const total = rows.reduce((sum, row) => sum + row.calls, 0);
  const parts = rows.map((row) => `${row.caller} ${row.calls}`).join(", ");
  return `${label} calls today (${NETWORK.name}, UTC): ${total}${parts ? ` (${parts})` : ""}`;
}
