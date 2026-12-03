import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * AssetClaw Markets API (https://api.assetclaw.xyz/v1, partner data for Asset Chain tokens). Read with the key in
 * ASSETCLAW_API_KEY (header x-api-key; never in a URL, so it cannot end up in logs or evidence).
 *
 * Metrics, for one token by contract address:
 * - median_price_change_24h_pct: how much the token's median hourly price over the 24 hours before the observation time
 *   differs from its median over the 24 hours before that, in percent. Each window uses 24 hourly closes from the
 *   token's pool (hourly candles, each hour carrying the last traded price forward); the median means one trade, or
 *   even several hours of pumping, in a thin pool cannot decide a market. The price is in the pool's own terms, so the
 *   quote token's USD price plays no part.
 *   Candles are kept for the life of the pool, so anyone can recompute it later.
 * - price_usd, volume_24h_usd, liquidity_usd, holders, market_cap_usd: AssetClaw's live token figures. They have no
 *   history, so they are only accepted when read close to the observation time (data feeds).
 */
const BASE_URL = (process.env.ASSETCLAW_API_URL?.trim() || "https://api.assetclaw.xyz/v1").replace(/\/+$/, "");
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 5_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A live figure is accepted only if read this close to its observation time. */
export const MAX_LIVE_READ_DELAY_MS = 45 * 60_000;
/** Each 24-hour window needs a traded price no older than this before its window (otherwise the token is not trading). */
const MAX_PRICE_AGE_MS = 7 * DAY_MS;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const ASSETCLAW_LIVE_METRICS = ["price_usd", "volume_24h_usd", "liquidity_usd", "holders", "market_cap_usd"] as const;
export const ASSETCLAW_METRICS = ["median_price_change_24h_pct", ...ASSETCLAW_LIVE_METRICS] as const;
export type AssetClawMetric = typeof ASSETCLAW_METRICS[number];

export type Candle = { t: number; c: number };

function requireKey(): string {
  const key = process.env.ASSETCLAW_API_KEY?.trim();
  if (!key) throw new Error("ASSETCLAW_API_KEY is not set.");
  return key;
}

function checkAddress(value: string, label: string): string {
  if (!ADDRESS.test(value)) throw new Error(`AssetClaw ${label} is not a valid address.`);
  return value.toLowerCase();
}

async function getJson(path: string): Promise<{ body: unknown; text: string; sourceUrl: string; retrievedAt: string }> {
  const key = requireKey();
  const sourceUrl = `${BASE_URL}${path}`;
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(sourceUrl, { headers: { accept: "application/json", "x-api-key": key }, signal: controller.signal });
      if ((response.status === 429 || response.status >= 500) && attempt < 1) {
        const wait = Math.min(10, Number(response.headers.get("retry-after")) || 2);
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        continue;
      }
      if (response.status === 401) throw new Error("AssetClaw refused the API key (HTTP 401).");
      if (response.status === 429) throw new Error("AssetClaw rate limit reached (HTTP 429).");
      if (!response.ok) throw new Error(`AssetClaw returned HTTP ${response.status}.`);
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("AssetClaw response exceeded the size limit.");
      let body: unknown;
      try { body = JSON.parse(text); } catch { throw new Error("AssetClaw returned an invalid JSON response."); }
      if (!body || typeof body !== "object" || (body as { success?: unknown }).success !== true) {
        throw new Error("AssetClaw did not return a successful result.");
      }
      return { body: (body as { data?: unknown }).data, text, sourceUrl, retrievedAt: new Date().toISOString() };
    } catch (error) {
      if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
        throw new Error(`AssetClaw request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

const num = (value: unknown): number | null => {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

export type AssetClawToken = {
  address: string; symbol: string | null; mainPool: string | null; thinLiquidity: boolean;
  price_usd: number | null; volume_24h_usd: number | null; liquidity_usd: number | null; holders: number | null; market_cap_usd: number | null;
};

/** Pure: the fields we use from GET /tokens/{address}. */
export function parseAssetClawToken(data: unknown): AssetClawToken {
  const row = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const pool = typeof row.mainPool === "string" && ADDRESS.test(row.mainPool) ? row.mainPool.toLowerCase() : null;
  return {
    address: typeof row.address === "string" ? row.address.toLowerCase() : "",
    symbol: typeof row.symbol === "string" ? row.symbol : null,
    mainPool: pool,
    thinLiquidity: row.thinLiquidity === true,
    price_usd: num(row.priceUsd),
    volume_24h_usd: num(row.volume24h),
    liquidity_usd: num(row.liquidityUsd),
    holders: num(row.holders),
    market_cap_usd: num(row.marketCap),
  };
}

export async function fetchAssetClawToken(tokenAddress: string): Promise<{ token: AssetClawToken; text: string; sourceUrl: string; retrievedAt: string }> {
  const address = checkAddress(tokenAddress, "token");
  const { body, text, sourceUrl, retrievedAt } = await getJson(`/tokens/${address}`);
  return { token: parseAssetClawToken(body), text, sourceUrl, retrievedAt };
}

/** Each token's deepest pool right now (used to pin the pool when a market is created). */
export async function fetchAssetClawMainPools(tokenAddresses: readonly string[]): Promise<Map<string, string>> {
  const pools = new Map<string, string>();
  for (const address of [...new Set(tokenAddresses.map((value) => value.toLowerCase()))]) {
    try {
      const { token } = await fetchAssetClawToken(address);
      if (token.mainPool) pools.set(address, token.mainPool);
      else console.error(`AssetClaw lists no pool for token ${address}.`);
    } catch (error) {
      console.error(`Could not read AssetClaw token ${address}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return pools;
}

/** Pure: hourly candles from GET /pairs/{pool}/candles (t in seconds or ms, c = close). */
export function parseCandles(data: unknown): Candle[] {
  const rows = Array.isArray(data) ? data : (data && typeof data === "object" && Array.isArray((data as { candles?: unknown }).candles) ? (data as { candles: unknown[] }).candles : []);
  const candles: Candle[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    let t = num(row.t);
    const c = num(row.c);
    if (t === null || c === null || c <= 0) continue;
    if (t < 1e12) t *= 1000; // seconds → ms
    candles.push({ t, c });
  }
  return candles.sort((a, b) => a.t - b.t);
}

/**
 * Pure: the median of the token's hourly closing prices over [windowEnd − 24h, windowEnd). Each of the 24 hours takes
 * the close of the last candle that opened before the hour ended (so a quiet hour keeps the last traded price). The
 * candle price is the pool's price1Per0 (token1 per token0): for token1 it is inverted. Null if there is no traded
 * price within MAX_PRICE_AGE_MS before the window.
 */
export function medianPrice24h(candles: readonly Candle[], windowEndMs: number, tokenIsToken0: boolean): number | null {
  const start = windowEndMs - DAY_MS;
  const values: number[] = [];
  let index = 0;
  let last: number | null = null;
  for (let hourEnd = start + HOUR_MS; hourEnd <= windowEndMs; hourEnd += HOUR_MS) {
    while (index < candles.length && candles[index].t < hourEnd) {
      // A price older than MAX_PRICE_AGE_MS before the window does not count: the token was not trading.
      if (candles[index].t >= start - MAX_PRICE_AGE_MS) last = candles[index].c;
      index++;
    }
    if (last === null) continue;
    values.push(tokenIsToken0 ? last : 1 / last);
  }
  // At least half the window must have a price, so a pool created in the last hour cannot settle a market.
  if (values.length < 12) return null;
  // The median of the hourly prices: moving it takes holding the price for more than half the day, not one trade.
  values.sort((a, b) => a - b);
  const middle = values.length / 2;
  return Number.isInteger(middle) ? (values[middle - 1] + values[middle]) / 2 : values[Math.floor(middle)];
}

/** Pure: percent change of the last 24 hours' median hourly price over the 24 hours before it. */
export function medianChangePercent(candles: readonly Candle[], observationMs: number, tokenIsToken0: boolean) {
  const last = medianPrice24h(candles, observationMs, tokenIsToken0);
  const previous = medianPrice24h(candles, observationMs - DAY_MS, tokenIsToken0);
  const change = last !== null && previous !== null && previous > 0 ? Number((((last - previous) / previous) * 100).toFixed(4)) : null;
  return { median_last_24h: last, median_previous_24h: previous, median_price_change_24h_pct: change };
}

/** Evidence for one market or data feed. */
export async function assetClawEvidence(input: {
  metric: string; tokenAddress: string; poolAddress?: string; observationMs: number;
}): Promise<DataSourceResult<Record<string, unknown>>> {
  const token = checkAddress(input.tokenAddress, "token");
  const metric = input.metric.trim();
  if (metric === "median_price_change_24h_pct") {
    if (!input.poolAddress) throw new Error("AssetClaw median-price evidence requires query.poolAddress.");
    const pool = checkAddress(input.poolAddress, "pool");
    // Both windows must be over: a reading before the observation time is refused.
    if (Date.now() < input.observationMs) throw new Error("The 24-hour window has not ended yet.");
    const pair = await getJson(`/pairs/${pool}`);
    const pairRow = (pair.body && typeof pair.body === "object" ? pair.body : {}) as Record<string, unknown>;
    const token0 = String(pairRow.token0 ?? "").toLowerCase();
    const token1 = String(pairRow.token1 ?? "").toLowerCase();
    if (token0 !== token && token1 !== token) throw new Error(`Pool ${pool} does not trade token ${token}.`);
    const from = Math.floor((input.observationMs - 2 * DAY_MS - MAX_PRICE_AGE_MS) / 1000);
    const candles = await getJson(`/pairs/${pool}/candles?interval=1h&limit=2000&from=${from}`);
    const parsed = parseCandles(candles.body);
    const result = medianChangePercent(parsed, input.observationMs, token0 === token);
    return {
      provider: "assetclaw",
      sourceUrl: candles.sourceUrl,
      retrievedAt: candles.retrievedAt,
      contentHash: createHash("sha256").update(pair.text).update(candles.text).digest("hex"),
      data: {
        ...result, token, pool, token0, token1, candles_used: parsed.length,
        observation_time: new Date(input.observationMs).toISOString(), credit: "Data: AssetClaw Markets (assetclaw.xyz/markets)",
      },
    };
  }
  if (!(ASSETCLAW_LIVE_METRICS as readonly string[]).includes(metric)) throw new Error(`Unknown AssetClaw metric ${metric}.`);
  const { token: reading, text, sourceUrl, retrievedAt } = await fetchAssetClawToken(token);
  if (Math.abs(Date.parse(retrievedAt) - input.observationMs) > MAX_LIVE_READ_DELAY_MS) {
    throw new Error("AssetClaw live figures have no history; this reading is too far from the observation time.");
  }
  return {
    provider: "assetclaw",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: { ...reading, credit: "Data: AssetClaw Markets (assetclaw.xyz/markets)" },
  };
}

/** What a median-price market's card shows from the moment it is listed. Never used to resolve the market. */
export type AssetClawListingSnapshot = {
  /** Median of the last 24 hourly prices at listing, in US dollars: the price the market compares against. */
  value: number;
  /** How that median moved against the 24 hours before it, in percent. */
  change24h?: number;
  /** The last 24 hourly prices in US dollars (oldest first), for the card's chart. */
  trend?: number[];
  at: string;
  basis: "median_24h_usd";
};

/**
 * Pure: the card snapshot from a pool's hourly candles. Pool prices are in the pool's own units, so they are turned
 * into US dollars with the token's live USD price (ratio to the latest pool price). Null without a USD price or enough
 * history.
 */
export function listingSnapshotFromCandles(
  candles: readonly Candle[],
  nowMs: number,
  tokenIsToken0: boolean,
  priceUsd: number | null,
): AssetClawListingSnapshot | null {
  if (priceUsd === null || !(priceUsd > 0)) return null;
  const inWindow = candles.filter((candle) => candle.t < nowMs);
  if (inWindow.length === 0) return null;
  const toToken = (c: number) => (tokenIsToken0 ? c : 1 / c);
  const latest = toToken(inWindow[inWindow.length - 1].c);
  if (!(latest > 0)) return null;
  const usdPerUnit = priceUsd / latest;
  const { median_last_24h: median, median_price_change_24h_pct: change } = medianChangePercent(inWindow, nowMs, tokenIsToken0);
  if (median === null) return null;
  // One price per hour over the last day, carrying the last traded price through quiet hours.
  const trend: number[] = [];
  let index = 0;
  let last: number | null = null;
  for (let hourEnd = nowMs - DAY_MS + HOUR_MS; hourEnd <= nowMs; hourEnd += HOUR_MS) {
    while (index < inWindow.length && inWindow[index].t < hourEnd) { last = inWindow[index].c; index++; }
    if (last !== null) trend.push(Number((toToken(last) * usdPerUnit).toPrecision(6)));
  }
  return {
    value: Number((median * usdPerUnit).toPrecision(6)),
    ...(change !== null ? { change24h: Number(change.toFixed(2)) } : {}),
    ...(trend.length >= 2 ? { trend } : {}),
    at: new Date(nowMs).toISOString(),
    basis: "median_24h_usd",
  };
}

/**
 * Pure: the card chart for a token, in US dollars: one price per hour over the last day, carrying the last traded
 * price through quiet hours (and from before the day when nothing traded in it). Needs no median, so thinly traded
 * tokens still get a chart. When the pool has no trade at all in the candles, a flat line at the current price.
 */
export function hourlyUsdTrend(
  candles: readonly Candle[],
  nowMs: number,
  tokenIsToken0: boolean,
  priceUsd: number | null,
): { trend: number[]; change24h: number | null } | null {
  if (priceUsd === null || !(priceUsd > 0)) return null;
  const inWindow = candles.filter((candle) => candle.t < nowMs);
  if (inWindow.length === 0) {
    const flat = Number(priceUsd.toPrecision(6));
    return { trend: [flat, flat], change24h: 0 };
  }
  const toToken = (c: number) => (tokenIsToken0 ? c : 1 / c);
  const latest = toToken(inWindow[inWindow.length - 1].c);
  if (!(latest > 0)) return null;
  const usdPerUnit = priceUsd / latest;
  const trend: number[] = [];
  let index = 0;
  let last: number | null = null;
  for (let hourEnd = nowMs - DAY_MS + HOUR_MS; hourEnd <= nowMs; hourEnd += HOUR_MS) {
    while (index < inWindow.length && inWindow[index].t < hourEnd) { last = inWindow[index].c; index++; }
    if (last !== null) trend.push(Number((toToken(last) * usdPerUnit).toPrecision(6)));
  }
  if (trend.length < 2) {
    const flat = Number(priceUsd.toPrecision(6));
    return { trend: [flat, flat], change24h: 0 };
  }
  const change = trend[0] > 0 ? ((trend[trend.length - 1] - trend[0]) / trend[0]) * 100 : null;
  return { trend, change24h: change === null ? null : Number(change.toFixed(2)) };
}

/** The card chart for a token's pinned pool, read live from AssetClaw. Throws with the reason when it cannot. */
export async function fetchAssetClawTrend(tokenAddress: string, poolAddress: string, nowMs: number): Promise<{ trend: number[]; change24h: number | null } | null> {
  const token = checkAddress(tokenAddress, "token");
  const pool = checkAddress(poolAddress, "pool");
  const [{ token: reading }, pair] = await Promise.all([fetchAssetClawToken(token), getJson(`/pairs/${pool}`)]);
  const pairRow = (pair.body && typeof pair.body === "object" ? pair.body : {}) as Record<string, unknown>;
  const token0 = String(pairRow.token0 ?? "").toLowerCase();
  const token1 = String(pairRow.token1 ?? "").toLowerCase();
  if (token0 !== token && token1 !== token) throw new Error(`Pool ${pool} does not trade token ${token}.`);
  if (!(reading.price_usd !== null && reading.price_usd > 0)) throw new Error(`AssetClaw has no US dollar price for token ${token}.`);
  const from = Math.floor((nowMs - DAY_MS - MAX_PRICE_AGE_MS) / 1000);
  const candles = await getJson(`/pairs/${pool}/candles?interval=1h&limit=2000&from=${from}`);
  return hourlyUsdTrend(parseCandles(candles.body), nowMs, token0 === token, reading.price_usd);
}

/** The card snapshot for a token's pinned pool, read live from AssetClaw. Null when anything is missing. */
export async function fetchAssetClawListingSnapshot(tokenAddress: string, poolAddress: string, nowMs: number): Promise<AssetClawListingSnapshot | null> {
  const token = checkAddress(tokenAddress, "token");
  const pool = checkAddress(poolAddress, "pool");
  const [{ token: reading }, pair] = await Promise.all([fetchAssetClawToken(token), getJson(`/pairs/${pool}`)]);
  const pairRow = (pair.body && typeof pair.body === "object" ? pair.body : {}) as Record<string, unknown>;
  const token0 = String(pairRow.token0 ?? "").toLowerCase();
  const token1 = String(pairRow.token1 ?? "").toLowerCase();
  if (token0 !== token && token1 !== token) return null;
  const from = Math.floor((nowMs - 2 * DAY_MS - MAX_PRICE_AGE_MS) / 1000);
  const candles = await getJson(`/pairs/${pool}/candles?interval=1h&limit=2000&from=${from}`);
  return listingSnapshotFromCandles(parseCandles(candles.body), nowMs, token0 === token, reading.price_usd);
}
