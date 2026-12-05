/**
 * Quick Rounds prices. Each asset has its own Quick Rounds contract (the same contract, deployed once per asset).
 * Gold uses PAX Gold (PAXG), a token backed 1:1 by one troy ounce of gold, so it trades around the clock like the others.
 *
 * The asset's USD price at a 5-minute boundary T is the close of the 1-minute candle that ends at T
 * (the last trade before T), from Coinbase Exchange's public API, or Binance's public market-data API as a backup.
 * Free, no keys. Pure helpers are exported for tests.
 */
export const ROUND_SECONDS = 300;
/** Wait this long after a boundary before reading its price, so the exchange's 1-minute candle is final. */
export const SETTLE_DELAY_SECONDS = 90;
/** The contract refuses a price 30 minutes after its time; stop trying a minute before that. */
export const PRICE_DEADLINE_SECONDS = 30 * 60;
export const LAST_TRY_SECONDS = PRICE_DEADLINE_SECONDS - 60;

export type QuickAsset = "BTC" | "ETH" | "GOLD" | "SOL";
export const QUICK_ASSETS: Record<QuickAsset, { name: string; coinbase: string; binance: string; envAddress: string }> = {
  BTC: { name: "Bitcoin", coinbase: "BTC-USD", binance: "BTCUSDT", envAddress: "QUICK_ROUNDS_ADDRESS" },
  ETH: { name: "Ethereum", coinbase: "ETH-USD", binance: "ETHUSDT", envAddress: "QUICK_ROUNDS_ETH_ADDRESS" },
  GOLD: { name: "Gold (PAXG)", coinbase: "PAXG-USD", binance: "PAXGUSDT", envAddress: "QUICK_ROUNDS_GOLD_ADDRESS" },
  SOL: { name: "Solana", coinbase: "SOL-USD", binance: "SOLUSDT", envAddress: "QUICK_ROUNDS_SOL_ADDRESS" },
};

/** Pure: the assets switched on (an address set for them), in a fixed order. */
export function configuredQuickAssets(env: NodeJS.ProcessEnv = process.env): Array<{ asset: QuickAsset; address: string }> {
  return (Object.keys(QUICK_ASSETS) as QuickAsset[])
    .map((asset) => ({ asset, address: env[QUICK_ASSETS[asset].envAddress]?.trim() ?? "" }))
    .filter((item) => item.address !== "");
}

export const SOURCE_COINBASE = 1;
export const SOURCE_BINANCE = 2;

/**
 * The largest move the bot accepts between two neighbouring 5-minute boundaries: 5%. Bitcoin almost never moves
 * that much in 5 minutes (nor do Ethereum, gold or Solana in normal trading), so a bigger jump is treated as a bad reading (an exchange glitch or a broken response).
 * That price is not recorded, and if no believable price arrives within 30 minutes the rounds that need it are
 * refunded by the contract, instead of being settled on a wrong number.
 */
export const MAX_MOVE_BPS = 500n;

/** True when `next` differs from `previous` by more than `maxBps` (basis points of `previous`). */
export function priceJumpTooLarge(previous: bigint, next: bigint, maxBps: bigint = MAX_MOVE_BPS): boolean {
  if (previous <= 0n) return false;
  const diff = next > previous ? next - previous : previous - next;
  return diff * 10_000n > previous * maxBps;
}
export type QuickPrice = { time: number; price: bigint; source: 1 | 2; sourceUrl: string };

const TIMEOUT_MS = 8_000;

/** Boundaries whose price should be recorded now: at least 90 s old, still inside the contract's window. Oldest first. */
export function dueBoundaries(nowSeconds: number): number[] {
  const newest = Math.floor((nowSeconds - SETTLE_DELAY_SECONDS) / ROUND_SECONDS) * ROUND_SECONDS;
  const result: number[] = [];
  for (let time = newest; time > nowSeconds - LAST_TRY_SECONDS; time -= ROUND_SECONDS) result.unshift(time);
  return result;
}

/** "84123.45" → 8412345000000n (8 decimals), exactly, without floating point. */
export function toPrice8(value: string): bigint {
  const text = value.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`Not a price: ${value}`);
  const [whole, fraction = ""] = text.split(".");
  const price = BigInt(whole!) * 100_000_000n + BigInt((fraction + "00000000").slice(0, 8));
  if (price <= 0n) throw new Error("Price must be positive.");
  return price;
}

/** Coinbase candles: [time, low, high, open, close, volume], newest first. The candle starting at T-60 closes at T. */
export function coinbaseCloseAt(body: unknown, time: number): bigint {
  if (!Array.isArray(body)) throw new Error("Coinbase returned an unexpected response.");
  const candle = body.find((row) => Array.isArray(row) && Number(row[0]) === time - 60) as unknown[] | undefined;
  if (!candle) throw new Error(`Coinbase has no 1-minute candle ending at ${new Date(time * 1000).toISOString()}.`);
  return toPrice8(String(candle[4]));
}

/** Binance klines: [openTime ms, open, high, low, close, ...]. The candle opening at T-60 closes at T. */
export function binanceCloseAt(body: unknown, time: number): bigint {
  if (!Array.isArray(body)) throw new Error("Binance returned an unexpected response.");
  const candle = body.find((row) => Array.isArray(row) && Number(row[0]) === (time - 60) * 1000) as unknown[] | undefined;
  if (!candle) throw new Error(`Binance has no 1-minute candle ending at ${new Date(time * 1000).toISOString()}.`);
  return toPrice8(String(candle[4]));
}

async function getJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept: "application/json", "user-agent": "asset-oracle-quick-rounds" }, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export function coinbaseUrl(time: number, asset: QuickAsset = "BTC"): string {
  const start = new Date((time - 120) * 1000).toISOString();
  const end = new Date(time * 1000).toISOString();
  return `https://api.exchange.coinbase.com/products/${QUICK_ASSETS[asset].coinbase}/candles?granularity=60&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
}

export function binanceUrl(time: number, asset: QuickAsset = "BTC"): string {
  return `https://data-api.binance.vision/api/v3/klines?symbol=${QUICK_ASSETS[asset].binance}&interval=1m&startTime=${(time - 60) * 1000}&limit=1`;
}

/** The price at boundary `time`: Coinbase first, Binance if Coinbase fails. */
export async function readQuickPrice(time: number, log: (message: string) => void = console.log, asset: QuickAsset = "BTC"): Promise<QuickPrice> {
  const coinbase = coinbaseUrl(time, asset);
  try {
    return { time, price: coinbaseCloseAt(await getJson(coinbase), time), source: SOURCE_COINBASE, sourceUrl: coinbase };
  } catch (error) {
    log(`Coinbase ${asset} price for ${new Date(time * 1000).toISOString()} failed (${error instanceof Error ? error.message : "unknown"}); trying Binance.`);
  }
  const binance = binanceUrl(time, asset);
  return { time, price: binanceCloseAt(await getJson(binance), time), source: SOURCE_BINANCE, sourceUrl: binance };
}
