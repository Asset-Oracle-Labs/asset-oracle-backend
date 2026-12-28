import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { database } from "../config/database.js";
import { adminCard } from "./adminMessages.js";
import { notifyOnce } from "./telegramNotifier.js";
import { readMedianQuickPrice, ROUND_SECONDS, type QuickAsset } from "./quickRoundsPrice.js";

/**
 * Security audit 12 Dec 2026, finding 4: one operator key records every Quick Rounds price, and the contract accepts
 * a price from the moment its boundary passes. A stolen key could record a tilted price (within the contract's 5%
 * guard) before the bot does; the bot would then find the boundary already priced and move on.
 *
 * This watch remembers every price the bot itself is about to record (before it sends the transaction). On each run
 * it looks at the boundaries already priced on-chain: a price the bot did not send is reported to the admin group,
 * with how far it is from the public price (the middle of Coinbase, Binance and Kraken). Read-only: it never sends
 * a transaction and never stops the bot from recording prices.
 */

/** Rows older than this are deleted; the contract only accepts a price for 30 minutes. */
const KEEP_HOURS = 48;

export type PriceCheck =
  | { kind: "ours" }
  | { kind: "before-watch" }
  | { kind: "outside-bot" };

/** Pure: whether an on-chain price at `time` came from this bot. */
export function classifyRecordedPrice(input: {
  time: number;
  onchainPrice: bigint;
  ownPrices: readonly bigint[];
  watchStartedAt: number;
}): PriceCheck {
  if (input.time <= input.watchStartedAt) return { kind: "before-watch" };
  return input.ownPrices.includes(input.onchainPrice) ? { kind: "ours" } : { kind: "outside-bot" };
}

/** Pure: the gap between two 8-decimal prices, in basis points of the reference. */
export function gapBps(price: bigint, reference: bigint): number {
  if (reference <= 0n) return 0;
  const diff = price > reference ? price - reference : reference - price;
  return Number((diff * 10_000n) / reference);
}

function usd(price: bigint): string {
  return `$${(Number(price) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/** Pure: the admin alert for a price the bot did not record. */
export function buildOutsidePriceAlert(input: {
  label: string;
  time: number;
  onchainPrice: bigint;
  reference: bigint | null;
  /** Deep audit D7: the boundary just before was blank, so the contract's 5% check didn't apply to this price. */
  guardSkipped?: boolean;
}): string {
  const when = new Date(input.time * 1000).toISOString().slice(11, 16);
  const facts: Array<[string, string]> = [["Recorded", usd(input.onchainPrice)]];
  if (input.reference !== null) {
    const gap = gapBps(input.onchainPrice, input.reference);
    facts.push(["Public price", usd(input.reference)], ["Gap", `${(gap / 100).toFixed(2)}%`]);
  } else {
    facts.push(["Public price", "couldn't read"]);
  }
  return adminCard({
    icon: "🚨",
    title: `Quick Rounds: ${input.label} price for ${when} UTC wasn't recorded by the bot`,
    lines: [
      "Someone used the Quick Rounds operator key outside the bot. If it wasn't you, the key may be stolen.",
      ...(input.guardSkipped ? ["The boundary just before it was blank, so the contract's 5% check didn't apply to this price."] : []),
    ],
    facts,
    action: "If it wasn't you, pause Quick Rounds and announce a new operator wallet.",
  });
}

let tablesReady: Promise<void> | null = null;
function ensureTables(): Promise<void> {
  tablesReady ??= (async () => {
    await database.query(`CREATE TABLE IF NOT EXISTS quick_round_own_prices (
      contract TEXT NOT NULL, boundary BIGINT NOT NULL, price NUMERIC(78, 0) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (contract, boundary, price))`);
    await database.query(`CREATE TABLE IF NOT EXISTS quick_round_price_checks (
      contract TEXT NOT NULL, boundary BIGINT NOT NULL, outcome TEXT NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (contract, boundary))`);
    await database.query(`CREATE TABLE IF NOT EXISTS quick_round_watch_start (
      contract TEXT PRIMARY KEY, started_at BIGINT NOT NULL)`);
    await database.query(`CREATE TABLE IF NOT EXISTS quick_round_fast_timings (
      contract TEXT NOT NULL, boundary BIGINT NOT NULL, stages JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (contract, boundary))`);
    // Row-level security on with no policies, like every other table: only the backend (table owner) reads these.
    for (const table of ["quick_round_own_prices", "quick_round_price_checks", "quick_round_watch_start", "quick_round_fast_timings"]) {
      await database.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`).catch((error) => {
        console.warn(`Could not turn on row-level security for ${table}:`, error instanceof Error ? error.message : "unknown error");
      });
    }
  })().catch((error) => { tablesReady = null; throw error; });
  return tablesReady;
}

/**
 * Incident 15 Dec 2026: the database refused a connection (pooler full) at the moment the bot noted its BTC price, the
 * bot sent the price anyway, and the next run reported the bot's own transaction as someone else's. Now the note is
 * retried, a note that still can't be saved is kept in a small file on this server (read by the check below), and the
 * worker holds the price back for a later run unless its boundary is close to being refunded.
 */

/** Waits between tries when the note can't be saved: about 4 seconds in all. */
const REMEMBER_RETRY_DELAYS_MS = [1_000, 3_000] as const;
/**
 * A price whose note couldn't be saved is still sent once its boundary is this old, so rounds are not refunded over a
 * database outage (the contract refunds a boundary at 30 minutes; the admins are told about a missing price at 15).
 */
export const SEND_UNSAVED_AFTER_SECONDS = 20 * 60;

type PendingOwnPrice = { contract: string; boundary: number; price: string; savedAt: number };

/** The file that keeps notes the database didn't take. Same server and container as the next run. */
export function pendingOwnPricesFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.QUICK_ROUNDS_PENDING_FILE?.trim() || join(tmpdir(), "asset-oracle-quick-rounds-own-prices.json");
}

/** Notes kept in the file, newest 48 hours only. A missing or unreadable file reads as none. */
export function readPendingOwnPrices(file: string = pendingOwnPricesFile(), nowMs: number = Date.now()): PendingOwnPrice[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PendingOwnPrice =>
      !!item && typeof item === "object"
      && typeof item.contract === "string" && Number.isSafeInteger(item.boundary)
      && typeof item.price === "string" && /^\d{1,78}$/.test(item.price)
      && typeof item.savedAt === "number" && nowMs - item.savedAt < KEEP_HOURS * 3_600_000);
  } catch {
    return [];
  }
}

function writePendingOwnPrices(file: string, items: readonly PendingOwnPrice[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(items), { mode: 0o600 });
  renameSync(temporary, file);
}

/** Adds notes to the file. Never throws. */
export function addPendingOwnPrices(
  contract: string, prices: ReadonlyArray<{ time: number; price: bigint }>, file: string = pendingOwnPricesFile(), nowMs: number = Date.now(),
): boolean {
  try {
    const key = contract.toLowerCase();
    const items = readPendingOwnPrices(file, nowMs);
    for (const { time, price } of prices) {
      if (!items.some((item) => item.contract === key && item.boundary === time && item.price === price.toString())) {
        items.push({ contract: key, boundary: time, price: price.toString(), savedAt: nowMs });
      }
    }
    writePendingOwnPrices(file, items);
    return true;
  } catch (error) {
    console.warn("Could not keep the bot's own Quick Rounds prices on this server either:", error instanceof Error ? error.message : "unknown error");
    return false;
  }
}

function removePendingOwnPrices(contract: string, file: string, nowMs: number): void {
  try {
    const key = contract.toLowerCase();
    const items = readPendingOwnPrices(file, nowMs);
    const left = items.filter((item) => item.contract !== key);
    if (left.length !== items.length) writePendingOwnPrices(file, left);
  } catch {
    // The notes stay in the file and are tried again on the next run; they are harmless duplicates.
  }
}

/** Pure: whether prices whose note couldn't be saved should still be sent now (a boundary is close to its refund). */
export function sendWithoutSavedNote(times: readonly number[], nowSeconds: number): boolean {
  return times.some((time) => nowSeconds - time >= SEND_UNSAVED_AFTER_SECONDS);
}

async function saveOwnPrices(contract: string, prices: ReadonlyArray<{ time: number; price: bigint }>): Promise<void> {
  await ensureTables();
  await database.query(
    `INSERT INTO quick_round_own_prices (contract, boundary, price)
     SELECT $1, unnest($2::bigint[]), unnest($3::numeric[]) ON CONFLICT DO NOTHING`,
    [contract.toLowerCase(), prices.map((item) => String(item.time)), prices.map((item) => item.price.toString())],
  );
}

/**
 * Remember the prices the bot is about to send, before it sends them, so they are never mistaken for someone else's.
 * Tries three times. Returns false when the database still didn't take them; they are then kept in a file on this
 * server instead, which the check below also reads. Never throws.
 */
export async function rememberOwnPrices(
  contract: string,
  prices: ReadonlyArray<{ time: number; price: bigint }>,
  options: { sleep?: (ms: number) => Promise<void>; file?: string } = {},
): Promise<boolean> {
  if (prices.length === 0) return true;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 0; attempt <= REMEMBER_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(REMEMBER_RETRY_DELAYS_MS[attempt - 1]!);
    try {
      await saveOwnPrices(contract, prices);
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  console.warn("Could not remember the bot's own Quick Rounds prices:", lastError instanceof Error ? lastError.message : "unknown error");
  addPendingOwnPrices(contract, prices, options.file ?? pendingOwnPricesFile());
  return false;
}

/** Opens the database and makes the tables ready ahead of a round's end, so the first note isn't slowed. Never throws. */
export async function warmUpPriceWatch(): Promise<void> {
  try { await ensureTables(); } catch { /* the run makes them ready later anyway */ }
}

/**
 * Owner, 28 Dec 2026: when each step of a fast result happened, in seconds after the round's end, so the time to a
 * result can be measured and improved. Kept 2 days. Never throws.
 */
export async function saveFastTiming(contract: string, boundary: number, stages: Record<string, number>): Promise<void> {
  try {
    await ensureTables();
    await database.query(
      "INSERT INTO quick_round_fast_timings (contract, boundary, stages) VALUES ($1, $2, $3) ON CONFLICT (contract, boundary) DO NOTHING",
      [contract.toLowerCase(), String(boundary), JSON.stringify(stages)],
    );
    await database.query("DELETE FROM quick_round_fast_timings WHERE created_at < NOW() - INTERVAL '2 days'");
  } catch {
    // Timing is only for measuring; it never stops a run.
  }
}

/**
 * Check every boundary already priced on-chain that this watch hasn't looked at yet. `recorded` holds the on-chain
 * prices the worker just read (boundary → price). Never throws.
 */
export async function checkRecordedPrices(input: {
  asset: QuickAsset;
  label: string;
  contract: string;
  nowSeconds: number;
  recorded: ReadonlyMap<number, bigint>;
  readReference?: (time: number, asset: QuickAsset) => Promise<bigint>;
  /** Reads an on-chain price (0 when blank), to tell whether the contract's 5% check was skipped. */
  readPrice?: (time: number) => Promise<bigint>;
  /** The file with notes the database didn't take (tests use their own). */
  pendingFile?: string;
}): Promise<void> {
  const contract = input.contract.toLowerCase();
  const readReference = input.readReference
    ?? (async (time: number, asset: QuickAsset) => (await readMedianQuickPrice(time, () => undefined, asset)).price);
  const pendingFile = input.pendingFile ?? pendingOwnPricesFile();
  try {
    await ensureTables();
    // Notes an earlier run kept on this server because the database didn't take them: save them now, and count them
    // as the bot's own below either way.
    const pending = readPendingOwnPrices(pendingFile).filter((item) => item.contract === contract);
    if (pending.length > 0) {
      try {
        await saveOwnPrices(contract, pending.map((item) => ({ time: item.boundary, price: BigInt(item.price) })));
        removePendingOwnPrices(contract, pendingFile, Date.now());
      } catch {
        // Still in the file; tried again on the next run.
      }
    }
    // The first run starts the watch: prices recorded before then (by the bot's earlier version) are not judged.
    await database.query(
      "INSERT INTO quick_round_watch_start (contract, started_at) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [contract, String(input.nowSeconds)],
    );
    const start = await database.query<{ started_at: string }>("SELECT started_at::text FROM quick_round_watch_start WHERE contract = $1", [contract]);
    const watchStartedAt = Number(start.rows[0]?.started_at ?? input.nowSeconds);
    const times = [...input.recorded.keys()].filter((time) => (input.recorded.get(time) ?? 0n) > 0n);
    if (times.length === 0) return;
    const done = await database.query<{ boundary: string }>(
      "SELECT boundary::text FROM quick_round_price_checks WHERE contract = $1 AND boundary = ANY($2::bigint[])",
      [contract, times.map(String)],
    );
    const checked = new Set(done.rows.map((row) => Number(row.boundary)));
    const own = await database.query<{ boundary: string; price: string }>(
      "SELECT boundary::text, price::text FROM quick_round_own_prices WHERE contract = $1 AND boundary = ANY($2::bigint[])",
      [contract, times.map(String)],
    );
    const ownByTime = new Map<number, bigint[]>();
    for (const row of own.rows) {
      const list = ownByTime.get(Number(row.boundary)) ?? [];
      list.push(BigInt(row.price));
      ownByTime.set(Number(row.boundary), list);
    }
    for (const item of pending) {
      const list = ownByTime.get(item.boundary) ?? [];
      list.push(BigInt(item.price));
      ownByTime.set(item.boundary, list);
    }
    for (const time of times) {
      if (checked.has(time)) continue;
      const onchainPrice = input.recorded.get(time)!;
      const result = classifyRecordedPrice({ time, onchainPrice, ownPrices: ownByTime.get(time) ?? [], watchStartedAt });
      if (result.kind === "outside-bot") {
        const reference = await readReference(time, input.asset).catch(() => null);
        const before = input.recorded.get(time - ROUND_SECONDS)
          ?? (input.readPrice ? await input.readPrice(time - ROUND_SECONDS).catch(() => null) : null);
        const guardSkipped = before === 0n;
        console.error(`Quick Rounds ${input.asset}: price ${onchainPrice} at ${time} was not recorded by the bot (public ${reference ?? "unknown"}).`);
        const sent = await notifyOnce(
          `quick-rounds-outside:${input.asset}:${time}`,
          buildOutsidePriceAlert({ label: input.label, time, onchainPrice, reference, guardSkipped }),
          "admin",
        );
        // Telegram didn't take it: try again on the next run, while the boundary is still in view.
        if (!sent) continue;
      }
      await database.query(
        "INSERT INTO quick_round_price_checks (contract, boundary, outcome) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [contract, String(time), result.kind],
      );
    }
    await database.query("DELETE FROM quick_round_own_prices WHERE created_at < NOW() - make_interval(hours => $1::int)", [KEEP_HOURS]);
    await database.query("DELETE FROM quick_round_price_checks WHERE checked_at < NOW() - make_interval(hours => $1::int)", [KEEP_HOURS]);
  } catch (error) {
    console.error(`Quick Rounds ${input.asset} price check could not run:`, error instanceof Error ? error.message : "Unknown error");
  }
}
