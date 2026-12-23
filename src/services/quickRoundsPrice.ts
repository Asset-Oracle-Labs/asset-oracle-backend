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

export type QuickAsset = "BTC" | "ETH" | "GOLD" | "SOL" | "BNB" | "ZEC" | "HYPE" | "XRP";
export const QUICK_ASSETS: Record<QuickAsset, { name: string; coinbase: string; binance: string; kraken: string; envAddress: string }> = {
  BTC: { name: "Bitcoin", coinbase: "BTC-USD", binance: "BTCUSDT", kraken: "XBTUSD", envAddress: "QUICK_ROUNDS_ADDRESS" },
  ETH: { name: "Ethereum", coinbase: "ETH-USD", binance: "ETHUSDT", kraken: "ETHUSD", envAddress: "QUICK_ROUNDS_ETH_ADDRESS" },
  GOLD: { name: "Gold (PAXG)", coinbase: "PAXG-USD", binance: "PAXGUSDT", kraken: "PAXGUSD", envAddress: "QUICK_ROUNDS_GOLD_ADDRESS" },
  SOL: { name: "Solana", coinbase: "SOL-USD", binance: "SOLUSDT", kraken: "SOLUSD", envAddress: "QUICK_ROUNDS_SOL_ADDRESS" },
  // Owner's go-ahead (11 Dec 2026). Check before the mainnet deploy that all three exchanges return BNB candles.
  BNB: { name: "BNB", coinbase: "BNB-USD", binance: "BNBUSDT", kraken: "BNBUSD", envAddress: "QUICK_ROUNDS_BNB_ADDRESS" },
  // Owner, 22 Dec 2026: Zcash, Hyperliquid (HYPE) and XRP join the 5-minute rounds. Before each deploy, check that the
  // exchanges return 1-minute candles for the pair (mainnet needs at least two of the three to agree).
  ZEC: { name: "Zcash", coinbase: "ZEC-USD", binance: "ZECUSDT", kraken: "ZECUSD", envAddress: "QUICK_ROUNDS_ZEC_ADDRESS" },
  HYPE: { name: "Hyperliquid (HYPE)", coinbase: "HYPE-USD", binance: "HYPEUSDT", kraken: "HYPEUSD", envAddress: "QUICK_ROUNDS_HYPE_ADDRESS" },
  XRP: { name: "XRP", coinbase: "XRP-USD", binance: "XRPUSDT", kraken: "XRPUSD", envAddress: "QUICK_ROUNDS_XRP_ADDRESS" },
};

/** "BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE or XRP", for messages that list the Quick Rounds assets. */
export const QUICK_ASSET_LIST = (() => {
  const keys = Object.keys(QUICK_ASSETS);
  return `${keys.slice(0, -1).join(", ")} or ${keys[keys.length - 1]}`;
})();

/**
 * Pure: Quick Rounds on other chains (next contract version: the same five assets on BNB Chain and Base, same settings).
 * A chain takes part when its EVM_CHAINS_JSON entry lists contracts named quickRounds plus the asset (quickRoundsBTC,
 * quickRoundsETH, quickRoundsGOLD, quickRoundsSOL, quickRoundsBNB, quickRoundsZEC, quickRoundsHYPE or quickRoundsXRP), and QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_<chainId> holds that
 * chain's own operator key (one key per chain, so a stolen key reaches one chain only). The default chain keeps its
 * existing settings (QUICK_ROUNDS_ADDRESS and the rest) and is never listed here.
 */
export function quickRoundsOnOtherChains(
  chains: ReadonlyArray<{ chainId: number; name: string; default: boolean; enabled: boolean; contracts: Readonly<Record<string, string | undefined>> }>,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ chainId: number; name: string; key: string | undefined; assets: Array<{ asset: QuickAsset; address: string }> }> {
  return chains
    .filter((chain) => chain.enabled && !chain.default)
    .map((chain) => ({
      chainId: chain.chainId,
      name: chain.name,
      key: env[`QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_${chain.chainId}`]?.trim() || undefined,
      assets: (Object.keys(QUICK_ASSETS) as QuickAsset[])
        .map((asset) => ({ asset, address: chain.contracts[`quickRounds${asset}`] ?? "" }))
        .filter((item) => item.address !== ""),
    }))
    .filter((chain) => chain.assets.length > 0);
}

/** Pure: the assets switched on (an address set for them), in a fixed order. */
export function configuredQuickAssets(env: NodeJS.ProcessEnv = process.env): Array<{ asset: QuickAsset; address: string }> {
  return (Object.keys(QUICK_ASSETS) as QuickAsset[])
    .map((asset) => ({ asset, address: env[QUICK_ASSETS[asset].envAddress]?.trim() ?? "" }))
    .filter((item) => item.address !== "");
}

export const SOURCE_COINBASE = 1;
export const SOURCE_BINANCE = 2;
/** Mainnet: the middle price of Coinbase, Binance and Kraken (the contract's SOURCE_MEDIAN). */
export const SOURCE_MEDIAN = 3;
/** With only two of the three exchanges answering, they must agree within 0.5% or the boundary waits. */
export const TWO_SOURCE_MAX_GAP_BPS = 50n;

/**
 * The largest move the bot accepts between two neighbouring 5-minute boundaries: 5%. Bitcoin almost never moves
 * that much in 5 minutes (nor do Ethereum, gold, Solana or BNB in normal trading), so a bigger jump is treated as a bad reading (an exchange glitch or a broken response).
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
/** How many boundaries back the bot looks for an earlier price when the one just before is blank: 30 minutes. */
export const GAP_LOOKBACK_BOUNDARIES = 6;

/**
 * Deep security audit (12 Dec 2026), D7: the contract compares a new price only with the boundary just before it, and
 * checks nothing when that boundary is blank. So the bot never relies on that: when the boundary before is blank it
 * compares with the newest earlier price it can find within 30 minutes, with the same 5% limit. Only when nothing was
 * recorded in the last 30 minutes (a long outage) is there nothing to compare with. `read` returns 0 for a blank
 * boundary. Returns the price to compare with and its time, or null.
 */
export async function guardReference(
  time: number,
  read: (time: number) => Promise<bigint>,
  lookback: number = GAP_LOOKBACK_BOUNDARIES,
): Promise<{ time: number; price: bigint } | null> {
  for (let back = 1; back <= lookback; back++) {
    const earlier = time - back * ROUND_SECONDS;
    const price = await read(earlier);
    if (price > 0n) return { time: earlier, price };
  }
  return null;
}
export type QuickPrice = { time: number; price: bigint; source: 1 | 2 | 3; sourceUrl: string };

/** Pure: the source's name for logs and alerts. */
export function sourceName(source: number): string {
  return source === SOURCE_MEDIAN ? "middle of Coinbase, Binance and Kraken" : source === SOURCE_BINANCE ? "Binance" : "Coinbase";
}

/**
 * Pure: one price from several exchanges. Three readings: the middle one, so one wrong exchange can never decide a
 * round. Two readings: their average, only when they agree within 0.5%. Fewer: no price (the bot tries again, and the
 * contract refunds the round if nothing believable arrives within 30 minutes).
 */
export function middlePrice(readings: readonly bigint[]): bigint {
  const sorted = [...readings].filter((value) => value > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length >= 3) return sorted[Math.floor(sorted.length / 2)]!;
  if (sorted.length === 2) {
    const [low, high] = sorted as [bigint, bigint];
    if ((high - low) * 10_000n > low * TWO_SOURCE_MAX_GAP_BPS) throw new Error("Only two exchanges answered and they disagree by more than 0.5%.");
    return (low + high) / 2n;
  }
  throw new Error("Fewer than two exchanges answered.");
}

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

/** Kraken OHLC: result[pair] = [[time, open, high, low, close, vwap, volume, count], ...]. The candle at T-60 closes at T. */
export function krakenCloseAt(body: unknown, time: number): bigint {
  const record = body as { error?: unknown[]; result?: Record<string, unknown> } | null;
  if (!record || (Array.isArray(record.error) && record.error.length > 0) || !record.result) throw new Error("Kraken returned an unexpected response.");
  const rows = Object.entries(record.result).find(([key, value]) => key !== "last" && Array.isArray(value))?.[1] as unknown[] | undefined;
  const candle = rows?.find((row) => Array.isArray(row) && Number(row[0]) === time - 60) as unknown[] | undefined;
  if (!candle) throw new Error(`Kraken has no 1-minute candle ending at ${new Date(time * 1000).toISOString()}.`);
  return toPrice8(String(candle[4]));
}

export function krakenUrl(time: number, asset: QuickAsset = "BTC"): string {
  return `https://api.kraken.com/0/public/OHLC?pair=${QUICK_ASSETS[asset].kraken}&interval=1&since=${time - 180}`;
}

/** Mainnet: the middle of Coinbase, Binance and Kraken at boundary `time` (read at the same time). */
export async function readMedianQuickPrice(time: number, log: (message: string) => void = console.log, asset: QuickAsset = "BTC"): Promise<QuickPrice> {
  const sources: Array<[string, string, (body: unknown, time: number) => bigint]> = [
    ["Coinbase", coinbaseUrl(time, asset), coinbaseCloseAt],
    ["Binance", binanceUrl(time, asset), binanceCloseAt],
    ["Kraken", krakenUrl(time, asset), krakenCloseAt],
  ];
  const results = await Promise.allSettled(sources.map(async ([, url, parse]) => parse(await getJson(url), time)));
  const readings: bigint[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") readings.push(result.value);
    else log(`${sources[index]![0]} ${asset} price for ${new Date(time * 1000).toISOString()} failed (${result.reason instanceof Error ? result.reason.message : "unknown"}).`);
  });
  return { time, price: middlePrice(readings), source: SOURCE_MEDIAN, sourceUrl: sources.map(([, url]) => url).join(" | ") };
}

/** The price at boundary `time`: Coinbase first, Binance if Coinbase fails (testnet; mainnet uses readMedianQuickPrice). */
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

/**
 * Owner's report, 22 Dec 2026: Zcash really rose about 15% in a quarter of an hour (from about $602 to $690), and the
 * bot kept refusing every ZEC price for 30 minutes as a "bad reading", so those rounds had no start price and were
 * refunded. The contract only compares a price with the boundary just before it; when that boundary is blank, it checks
 * nothing, and the 5% limit came only from the bot's own look-back (deep audit D7), which then held on to a price that
 * was 15 to 30 minutes old.
 *
 * Now, when the boundary just before is blank, a move above 5% is still accepted if a second exchange confirms it:
 * at least two exchanges must agree on the new price within 0.5% (the same rule as two-source readings). A glitch on
 * one exchange can't pass that, and a real move is priced again within minutes. When the boundary just before has a
 * price, the 5% limit stays exactly as it was, because the contract refuses a bigger move there.
 */

/** Pure: true when the reference price is not the boundary just before `time`, so the contract won't check the move. */
export function referenceIsOlder(referenceTime: number, time: number): boolean {
  return time - referenceTime > ROUND_SECONDS;
}

/** Pure: how many readings are within `maxBps` of `price`. */
export function countAgreeing(readings: readonly bigint[], price: bigint, maxBps: bigint = TWO_SOURCE_MAX_GAP_BPS): number {
  if (price <= 0n) return 0;
  return readings.filter((value) => {
    if (value <= 0n) return false;
    const diff = value > price ? value - price : price - value;
    return diff * 10_000n <= price * maxBps;
  }).length;
}

/** Each exchange's close at boundary `time`, read again (Kraken on mainnet only). Failures are logged and left out. */
export async function readExchangeCloses(
  time: number,
  asset: QuickAsset,
  withKraken: boolean,
  log: (message: string) => void = console.log,
): Promise<Array<{ name: string; price: bigint }>> {
  const sources: Array<[string, string, (body: unknown, time: number) => bigint]> = [
    ["Coinbase", coinbaseUrl(time, asset), coinbaseCloseAt],
    ["Binance", binanceUrl(time, asset), binanceCloseAt],
    ...(withKraken ? [["Kraken", krakenUrl(time, asset), krakenCloseAt] as [string, string, (body: unknown, time: number) => bigint]] : []),
  ];
  const results = await Promise.allSettled(sources.map(async ([, url, parse]) => parse(await getJson(url), time)));
  const closes: Array<{ name: string; price: bigint }> = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") closes.push({ name: sources[index]![0], price: result.value });
    else log(`${sources[index]![0]} ${asset} check for ${new Date(time * 1000).toISOString()} failed (${result.reason instanceof Error ? result.reason.message : "unknown"}).`);
  });
  return closes;
}

/** True when at least two exchanges agree on `price` within 0.5%, so a big move is real and not one exchange's glitch. */
export async function jumpConfirmed(
  time: number,
  asset: QuickAsset,
  price: bigint,
  withKraken: boolean,
  log: (message: string) => void = console.log,
): Promise<{ confirmed: boolean; closes: Array<{ name: string; price: bigint }> }> {
  const closes = await readExchangeCloses(time, asset, withKraken, log);
  return { confirmed: countAgreeing(closes.map((item) => item.price), price) >= 2, closes };
}

/**
 * Sends boundaries' prices in one transaction, and if that one is refused, again one at a time, so a single refused
 * boundary doesn't hold back the others (final review L6). `send` returns true when its transaction succeeded and
 * may throw; a throw counts as a refusal.
 */
export async function recordInBatchOrSingly<T>(
  items: readonly T[], send: (batch: readonly T[]) => Promise<boolean>,
): Promise<{ recorded: T[]; refused: T[] }> {
  const attempt = async (batch: readonly T[]) => {
    try { return await send(batch); } catch { return false; }
  };
  if (items.length === 0) return { recorded: [], refused: [] };
  if (await attempt(items)) return { recorded: [...items], refused: [] };
  if (items.length === 1) return { recorded: [], refused: [...items] };
  const recorded: T[] = [];
  const refused: T[] = [];
  for (const item of items) (await attempt([item]) ? recorded : refused).push(item);
  return { recorded, refused };
}
