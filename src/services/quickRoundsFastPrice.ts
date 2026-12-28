/**
 * Quick Rounds settled within seconds of a round's end (owner, 28 Dec 2026: "I want the quick rounds to settle
 * immediately").
 *
 * The price at a boundary T is the close of the 1-minute candle that ends at T, and a candle's close is simply the last
 * trade before T. The bot used to wait 90 seconds for the exchanges to publish that candle. Now it reads the exchanges'
 * own trade lists a couple of seconds after T and takes the last trade before T: the same number the candle will show,
 * so rounds are settled on exactly the price they were before, only sooner.
 *
 * A trade list is only trusted once it already shows a trade at or after T. Then nothing before T can still arrive, so
 * the last trade before T is final. A quiet market that hasn't traded since T counts as final 5 seconds after T
 * (QUIET_FINAL_SECONDS). Until then the boundary waits (the bot asks again every couple of seconds), and
 * if an exchange is slow, quiet or unreachable for 90 seconds the old candle reading takes over exactly as before.
 *
 * Every exchange the network settles on must give a final price (mainnet: Coinbase, Binance and Kraken, middle price;
 * testnet: Coinbase). A fast price is never made from fewer exchanges than the candle reading would use, so it never
 * differs from it. Pi (both networks): the middle of Kraken, OKX and Bitget, all three final (owner, 28 Dec 2026).
 *
 * Pure helpers are exported for tests; every read takes the fetch function, so tests need no network.
 */
import {
  getJson, middlePrice, QUICK_ASSETS, ROUND_SECONDS, SETTLE_DELAY_SECONDS, SOURCE_BINANCE, SOURCE_COINBASE, SOURCE_MEDIAN, toPrice8,
  usesOtherExchanges, type QuickAsset, type QuickPrice,
} from "./quickRoundsPrice.js";

/** The bot asks for a fast price from this many seconds after a boundary (chain time). */
export const FAST_MIN_SECONDS = 2;
/** How often the bot asks again while an exchange's trade list hasn't yet shown a trade after the boundary. */
export const FAST_RETRY_MS = 2_000;
/** After this, the boundary is left to the 1-minute candle reading (SETTLE_DELAY_SECONDS), as before. */
export const FAST_WINDOW_SECONDS = SETTLE_DELAY_SECONDS;
/** How many pages of trades to read back on one exchange before giving up on a fast price. */
const MAX_PAGES = 4;
/**
 * Testnet, 28 Dec 2026: Gold and BNB trade rarely on Coinbase, so their rounds still waited 90 seconds for a trade
 * after the boundary. An exchange's public trade list shows a trade within a second of it happening, so once this many
 * seconds have passed with no trade after the boundary, the list is taken as final: its newest trade is the last one
 * before the boundary, exactly what the 1-minute candle will close on.
 */
export const QUIET_FINAL_SECONDS = 5;
/**
 * Pi's exchanges, checked 28 Dec 2026 (read-only probe from GitHub): OKX's public trade list showed a trade 2 to 5
 * seconds after it happened, so Pi's quiet rule waits 10 seconds. Kraken and Bitget keep a candle for a minute with no
 * trade, repeating the last price, so for them the last trade before the boundary counts however old it is.
 */
export const OTHER_EXCHANGES_QUIET_SECONDS = 10;

/** One trade: its time in milliseconds (fractions allowed), its price with 8 decimals, and the exchange's id. */
export type Trade = { ms: number; price: bigint; id: bigint };

/** Thrown when an exchange can't give a final price yet: the boundary waits, nothing is alerted. */
export class NotFinalYet extends Error {}
/**
 * Thrown when Coinbase has had no trade in the minute before the boundary, so it has no candle for that minute. The
 * candle reading then goes on without Coinbase (testnet: Binance; mainnet: the other two exchanges), and so does this.
 */
export class NoCandle extends Error {}

/** Pure: the boundary whose price can be read from trades now, if any: 2 to 90 seconds old (chain time). */
export function fastBoundaries(nowSeconds: number): number[] {
  const newest = Math.floor((nowSeconds - FAST_MIN_SECONDS) / ROUND_SECONDS) * ROUND_SECONDS;
  return nowSeconds - newest < FAST_WINDOW_SECONDS ? [newest] : [];
}

/**
 * Pure: "2026-12-28T01:20:00.123456Z" in milliseconds, to the microsecond. Date.parse may round a
 * microsecond time up into the next second, which would put a trade just before a boundary after it.
 */
export function isoMs(value: string): number {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/.exec(value.trim());
  if (!match) return NaN;
  const whole = Date.parse(`${match[1]}${match[3]}`);
  // Whole microseconds (cut, never rounded), which a millisecond count holds exactly enough to keep T - 1 us before T.
  const fraction = match[2] ? Number(`${match[2]}000000`.slice(0, 6)) / 1000 : 0;
  return whole + fraction;
}

/**
 * Pure: the last trade before boundary `time` (seconds), when the list is final for it: it already holds a trade at or
 * after `time`. `notBefore` (seconds), when given, is the earliest trade that counts: an exchange that leaves a quiet
 * minute out of its candles has no candle for that minute, so its fast price must not exist either.
 * `quiet` is true once QUIET_FINAL_SECONDS have passed since the boundary: the list then counts as final even with no
 * trade after it. Returns null when the list doesn't reach far enough back (more trades needed); throws NotFinalYet when
 * it isn't final, and NoCandle when the exchange had no trade in the minute before (only when `notBefore` is given).
 */
export function lastTradeBefore(trades: readonly Trade[], time: number, notBefore?: number, quiet: boolean = false): bigint | null {
  const boundary = time * 1000;
  if (!quiet && !trades.some((trade) => trade.ms >= boundary)) throw new NotFinalYet("no trade after the boundary yet");
  let last: Trade | null = null;
  for (const trade of trades) {
    if (trade.ms >= boundary) continue;
    if (!last || trade.ms > last.ms || (trade.ms === last.ms && trade.id > last.id)) last = trade;
  }
  if (!last) return null;
  if (notBefore !== undefined && last.ms < notBefore * 1000) throw new NoCandle("no trade in the minute before the boundary");
  return last.price;
}

/** Pure: Coinbase trades [{ trade_id, price, time }] (newest first). */
export function coinbaseTrades(body: unknown): Trade[] {
  if (!Array.isArray(body)) throw new Error("Coinbase returned an unexpected trade list.");
  return body.flatMap((row) => {
    const item = row as { trade_id?: unknown; price?: unknown; time?: unknown } | null;
    const ms = typeof item?.time === "string" ? isoMs(item.time) : NaN;
    if (!item || !Number.isFinite(ms) || !/^\d+$/.test(String(item.trade_id))) return [];
    return [{ ms, price: toPrice8(String(item.price)), id: BigInt(String(item.trade_id)) }];
  });
}

/** Pure: Binance aggregate trades [{ a, p, T }]. */
export function binanceTrades(body: unknown): Trade[] {
  if (!Array.isArray(body)) throw new Error("Binance returned an unexpected trade list.");
  return body.flatMap((row) => {
    const item = row as { a?: unknown; p?: unknown; T?: unknown } | null;
    if (!item || !Number.isFinite(Number(item.T)) || !/^\d+$/.test(String(item.a))) return [];
    return [{ ms: Number(item.T), price: toPrice8(String(item.p)), id: BigInt(String(item.a)) }];
  });
}

/** Pure: Kraken trades result[pair] = [[price, volume, time (s), side, type, misc, trade_id], ...] and result.last. */
export function krakenTrades(body: unknown): { trades: Trade[]; last: string } {
  const record = body as { error?: unknown[]; result?: Record<string, unknown> } | null;
  if (!record || (Array.isArray(record.error) && record.error.length > 0) || !record.result) throw new Error("Kraken returned an unexpected trade list.");
  const rows = Object.entries(record.result).find(([key, value]) => key !== "last" && Array.isArray(value))?.[1] as unknown[] | undefined;
  const trades = (rows ?? []).flatMap((row) => {
    if (!Array.isArray(row) || !Number.isFinite(Number(row[2]))) return [];
    return [{ ms: Number(row[2]) * 1000, price: toPrice8(String(row[0])), id: /^\d+$/.test(String(row[6])) ? BigInt(String(row[6])) : 0n }];
  });
  return { trades, last: String(record.result.last ?? "") };
}

/** Pure: OKX trades { code: "0", data: [{ tradeId, px, ts }] } (newest first). */
export function okxTrades(body: unknown): Trade[] {
  const record = body as { code?: unknown; data?: unknown } | null;
  if (!record || String(record.code) !== "0" || !Array.isArray(record.data)) throw new Error("OKX returned an unexpected trade list.");
  return record.data.flatMap((row) => {
    const item = row as { tradeId?: unknown; px?: unknown; ts?: unknown } | null;
    if (!item || !Number.isFinite(Number(item.ts)) || !/^\d+$/.test(String(item.tradeId))) return [];
    return [{ ms: Number(item.ts), price: toPrice8(String(item.px)), id: BigInt(String(item.tradeId)) }];
  });
}

/** Pure: Bitget trades { code: "00000", data: [{ tradeId, price, ts }] } (newest first). */
export function bitgetTrades(body: unknown): Trade[] {
  const record = body as { code?: unknown; data?: unknown } | null;
  if (!record || String(record.code) !== "00000" || !Array.isArray(record.data)) throw new Error("Bitget returned an unexpected trade list.");
  return record.data.flatMap((row) => {
    const item = row as { tradeId?: unknown; price?: unknown; ts?: unknown } | null;
    if (!item || !Number.isFinite(Number(item.ts)) || !/^\d+$/.test(String(item.tradeId))) return [];
    return [{ ms: Number(item.ts), price: toPrice8(String(item.price)), id: BigInt(String(item.tradeId)) }];
  });
}

type Fetch = (url: string) => Promise<unknown>;

export function coinbaseTradesUrl(asset: QuickAsset, after?: bigint): string {
  return `https://api.exchange.coinbase.com/products/${QUICK_ASSETS[asset].coinbase}/trades?limit=1000${after !== undefined ? `&after=${after}` : ""}`;
}

/**
 * Coinbase: its newest trades, then older pages until one reaches before the boundary. Its candles leave out a minute
 * with no trade, so a last trade older than a minute gives no fast price (the candle reading then decides, as before).
 */
export async function coinbaseTradePrice(time: number, asset: QuickAsset, fetchJson: Fetch = getJson, quiet: boolean = false): Promise<bigint> {
  const seen: Trade[] = [];
  let after: bigint | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const trades = coinbaseTrades(await fetchJson(coinbaseTradesUrl(asset, after)));
    if (trades.length === 0) break;
    seen.push(...trades);
    // The newest page is the whole list: with no trade after the boundary yet, only `quiet` makes it final.
    const price = lastTradeBefore(seen, time, time - 60, quiet);
    if (price !== null) return price;
    after = trades.reduce((low, trade) => (trade.id < low ? trade.id : low), trades[0]!.id);
  }
  throw new NotFinalYet("Coinbase's trade list doesn't reach the boundary");
}

export function binanceFirstAfterUrl(time: number, asset: QuickAsset): string {
  return `https://data-api.binance.vision/api/v3/aggTrades?symbol=${QUICK_ASSETS[asset].binance}&startTime=${time * 1000}&endTime=${time * 1000 + 59_999}&limit=1`;
}
export function binanceLatestUrl(asset: QuickAsset): string {
  return `https://data-api.binance.vision/api/v3/aggTrades?symbol=${QUICK_ASSETS[asset].binance}&limit=1`;
}
export function binanceByIdUrl(id: bigint, asset: QuickAsset): string {
  return `https://data-api.binance.vision/api/v3/aggTrades?symbol=${QUICK_ASSETS[asset].binance}&fromId=${id}&limit=1`;
}

/**
 * Binance: the first aggregate trade at or after the boundary, then the one just before it (aggregate trade ids run
 * one after another). Binance's candle for a quiet minute repeats the last price, so an older trade still counts.
 */
export async function binanceTradePrice(time: number, asset: QuickAsset, fetchJson: Fetch = getJson, quiet: boolean = false): Promise<bigint> {
  const first = binanceTrades(await fetchJson(binanceFirstAfterUrl(time, asset))).filter((trade) => trade.ms >= time * 1000);
  const next = first.sort((a, b) => (a.id < b.id ? -1 : 1))[0];
  if (!next && quiet) {
    // No trade since the boundary: the newest trade is the last one before it.
    const latest = binanceTrades(await fetchJson(binanceLatestUrl(asset)));
    const price = lastTradeBefore(latest, time, undefined, true);
    if (price === null || latest.some((trade) => trade.ms >= time * 1000)) throw new NotFinalYet("Binance traded after the boundary meanwhile");
    return price;
  }
  if (!next) throw new NotFinalYet("Binance has no trade after the boundary yet");
  if (next.id === 0n) throw new NotFinalYet("Binance has no trade before the boundary");
  const before = binanceTrades(await fetchJson(binanceByIdUrl(next.id - 1n, asset)));
  const price = lastTradeBefore([...before, next], time);
  if (price === null || !before.some((trade) => trade.id === next.id - 1n)) throw new NotFinalYet("Binance's trade just before the boundary wasn't returned");
  return price;
}

export function krakenTradesUrl(asset: QuickAsset, since: string): string {
  return `https://api.kraken.com/0/public/Trades?pair=${QUICK_ASSETS[asset].kraken}&since=${since}&count=1000`;
}

/**
 * Kraken: trades from a minute before the boundary, page by page, until one is at or after it. `quietCandles` (Pi):
 * Kraken keeps Pi's candle for a minute with no trade, at the last price, so trades from an hour back are read and the
 * last one before the boundary counts however old it is.
 */
export async function krakenTradePrice(time: number, asset: QuickAsset, fetchJson: Fetch = getJson, quiet: boolean = false, quietCandles: boolean = false): Promise<bigint> {
  const seen: Trade[] = [];
  const notBefore = quietCandles ? undefined : time - 60;
  let since = String(time - (quietCandles ? 3600 : 60));
  for (let page = 0; page < MAX_PAGES; page++) {
    const { trades, last } = krakenTrades(await fetchJson(krakenTradesUrl(asset, since)));
    seen.push(...trades);
    if (seen.some((trade) => trade.ms >= time * 1000)) {
      const price = lastTradeBefore(seen, time, notBefore);
      if (price === null) throw new NotFinalYet("Kraken has no trade in the minute before the boundary");
      return price;
    }
    if (trades.length < 1000 || !/^\d+$/.test(last) || last === since) {
      // The whole list since a minute before is read and nothing is after the boundary yet: final once quiet. Whether
      // Kraken keeps a candle for a minute with no trade isn't certain, so that case waits for the candle reading.
      if (quiet && seen.some((trade) => trade.ms < time * 1000)) return lastTradeBefore(seen, time, notBefore, true)!;
      break;
    }
    since = last;
  }
  throw new NotFinalYet("Kraken has no trade after the boundary yet");
}

export function okxTradesUrl(asset: QuickAsset): string {
  return `https://www.okx.com/api/v5/market/trades?instId=${QUICK_ASSETS[asset].okx}&limit=500`;
}
export function bitgetTradesUrl(asset: QuickAsset): string {
  return `https://api.bitget.com/api/v2/spot/market/fills?symbol=${QUICK_ASSETS[asset].bitget}&limit=100`;
}

/**
 * OKX: its newest 500 trades. Whether OKX keeps a candle for a minute with no trade isn't known (Pi trades there every
 * minute), so a last trade older than a minute waits for the candle reading.
 */
export async function okxTradePrice(time: number, asset: QuickAsset, fetchJson: Fetch = getJson, quiet: boolean = false): Promise<bigint> {
  let price: bigint | null;
  try {
    price = lastTradeBefore(okxTrades(await fetchJson(okxTradesUrl(asset))), time, time - 60, quiet);
  } catch (error) {
    if (error instanceof NoCandle) throw new NotFinalYet("OKX has no trade in the minute before the boundary");
    throw error;
  }
  if (price === null) throw new NotFinalYet("OKX's trade list doesn't reach the boundary");
  return price;
}

/** Bitget: its newest 100 trades. Bitget keeps a candle for a quiet minute at the last price, so any age counts. */
export async function bitgetTradePrice(time: number, asset: QuickAsset, fetchJson: Fetch = getJson, quiet: boolean = false): Promise<bigint> {
  const price = lastTradeBefore(bitgetTrades(await fetchJson(bitgetTradesUrl(asset))), time, undefined, quiet);
  if (price === null) throw new NotFinalYet("Bitget's trade list doesn't reach the boundary");
  return price;
}

/**
 * Pi: the middle of Kraken, OKX and Bitget, as the candle reading takes it, but only once all three are final, so it
 * never differs from that reading. Anything else waits, and after 90 seconds the candle reading decides.
 */
async function readFastOtherExchanges(time: number, asset: QuickAsset, fetchJson: Fetch, nowSeconds: number): Promise<QuickPrice> {
  const quiet = nowSeconds - time >= OTHER_EXCHANGES_QUIET_SECONDS;
  const names = ["Kraken", "OKX", "Bitget"];
  const results = await Promise.allSettled([
    krakenTradePrice(time, asset, fetchJson, quiet, true),
    okxTradePrice(time, asset, fetchJson, quiet),
    bitgetTradePrice(time, asset, fetchJson, quiet),
  ]);
  const reasons = results.flatMap((result, index) => result.status === "rejected"
    ? [`${names[index]}: ${result.reason instanceof Error ? result.reason.message : "unknown"}`] : []);
  if (reasons.length > 0) throw new NotFinalYet(reasons.join("; "));
  let price: bigint;
  try {
    price = middlePrice(results.map((result) => (result as PromiseFulfilledResult<bigint>).value));
  } catch (error) {
    throw new NotFinalYet(error instanceof Error ? error.message : "no middle price");
  }
  return {
    time,
    price,
    source: SOURCE_MEDIAN,
    sourceUrl: [krakenTradesUrl(asset, String(time - 3600)), okxTradesUrl(asset), bitgetTradesUrl(asset)].join(" | ") + " (trades)",
  };
}

/**
 * The price at boundary `time` from the exchanges' trades, by the same rule as the candle reading: on mainnet the
 * middle of Coinbase, Binance and Kraken (all three must be final), on testnet Coinbase. Throws NotFinalYet while any of
 * them can't give a final price; the caller tries again shortly, and the candle reading takes over after 90 seconds.
 */
export async function readFastQuickPrice(
  time: number, asset: QuickAsset, mainnet: boolean, fetchJson: Fetch = getJson, nowSeconds: number = Date.now() / 1000,
): Promise<QuickPrice> {
  if (usesOtherExchanges(asset)) return readFastOtherExchanges(time, asset, fetchJson, nowSeconds);
  const quiet = nowSeconds - time >= QUIET_FINAL_SECONDS;
  if (!mainnet) {
    // Testnet's rule: Coinbase's candle, or Binance's when Coinbase has none for that minute.
    try {
      return { time, price: await coinbaseTradePrice(time, asset, fetchJson, quiet), source: SOURCE_COINBASE, sourceUrl: `${coinbaseTradesUrl(asset)} (trades)` };
    } catch (error) {
      if (!(error instanceof NoCandle)) throw error;
    }
    return { time, price: await binanceTradePrice(time, asset, fetchJson, quiet), source: SOURCE_BINANCE, sourceUrl: `${binanceFirstAfterUrl(time, asset)} (trades)` };
  }
  const results = await Promise.allSettled([
    coinbaseTradePrice(time, asset, fetchJson, quiet),
    binanceTradePrice(time, asset, fetchJson, quiet),
    krakenTradePrice(time, asset, fetchJson, quiet),
  ]);
  const readings = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  // Coinbase with no candle for that minute is left out, as the candle reading leaves it out: the other two decide,
  // only if they agree within 0.5%. Any other exchange that isn't final yet makes the boundary wait.
  const coinbaseHasNoCandle = results[0]!.status === "rejected" && results[0]!.reason instanceof NoCandle;
  if (readings.length < (coinbaseHasNoCandle ? 2 : 3) || (coinbaseHasNoCandle && results.slice(1).some((result) => result.status === "rejected"))) {
    const reasons = results.flatMap((result, index) => result.status === "rejected"
      ? [`${["Coinbase", "Binance", "Kraken"][index]}: ${result.reason instanceof Error ? result.reason.message : "unknown"}`] : []);
    throw new NotFinalYet(reasons.join("; "));
  }
  return {
    time,
    price: middlePrice(readings),
    source: SOURCE_MEDIAN,
    sourceUrl: [coinbaseTradesUrl(asset), binanceFirstAfterUrl(time, asset), krakenTradesUrl(asset, String(time - 60))].join(" | ") + " (trades)",
  };
}

/**
 * Pure: the gas limit for recordPrices with `count` prices, used when the gas can't be worked out because the chain has
 * no block after the round's end yet. One price used about 53,500 gas on testnet (28 Dec 2026); this leaves about
 * double for each price, and what isn't used isn't paid.
 */
export function priceGasLimit(count: number): bigint {
  return 60_000n + 60_000n * BigInt(Math.max(1, count));
}
