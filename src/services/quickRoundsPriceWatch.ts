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
    // Row-level security on with no policies, like every other table: only the backend (table owner) reads these.
    for (const table of ["quick_round_own_prices", "quick_round_price_checks", "quick_round_watch_start"]) {
      await database.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`).catch((error) => {
        console.warn(`Could not turn on row-level security for ${table}:`, error instanceof Error ? error.message : "unknown error");
      });
    }
  })().catch((error) => { tablesReady = null; throw error; });
  return tablesReady;
}

/**
 * Remember the prices the bot is about to send, before it sends them, so they are never mistaken for someone else's.
 * Never throws: if the database is down the bot still records its prices (rounds must not be refunded over this).
 */
export async function rememberOwnPrices(contract: string, prices: ReadonlyArray<{ time: number; price: bigint }>): Promise<void> {
  if (prices.length === 0) return;
  try {
    await ensureTables();
    await database.query(
      `INSERT INTO quick_round_own_prices (contract, boundary, price)
       SELECT $1, unnest($2::bigint[]), unnest($3::numeric[]) ON CONFLICT DO NOTHING`,
      [contract.toLowerCase(), prices.map((item) => String(item.time)), prices.map((item) => item.price.toString())],
    );
  } catch (error) {
    console.warn("Could not remember the bot's own Quick Rounds prices:", error instanceof Error ? error.message : "unknown error");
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
}): Promise<void> {
  const contract = input.contract.toLowerCase();
  const readReference = input.readReference
    ?? (async (time: number, asset: QuickAsset) => (await readMedianQuickPrice(time, () => undefined, asset)).price);
  try {
    await ensureTables();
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
