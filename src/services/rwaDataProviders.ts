import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";

/**
 * Free-tier friendly access to DeFiLlama and DexScreener for RWA markets.
 *
 * - Requests to each provider are made one at a time with a minimum gap between them.
 * - 429 and 5xx responses are retried with backoff, honouring Retry-After.
 * - One /protocols download serves every RWA metric in a run (total, per-protocol value and growth).
 * - A batch price request covers every token a run needs.
 */

const REQUEST_TIMEOUT_MS = 20_000;
// DeFiLlama's /protocols list is several megabytes.
const MAX_RESPONSE_BYTES = 25_000_000;
const MAX_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 15_000;
const MIN_INTERVAL_MS: Record<string, number> = { defillama: 1_500, dexscreener: 1_000 };

/** A DexScreener pool must hold at least this much liquidity to be used; thin pools are easy to push around. */
export const DEFAULT_MIN_LIQUIDITY_USD = 50_000;
/** A DeFiLlama historical price must come from within this window of the requested time. */
const MAX_PRICE_TIME_GAP_MS = 30 * 60_000;

const lastRequestStart = new Map<string, number>();
const requestChains = new Map<string, Promise<void>>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function waitForTurn(provider: string): Promise<void> {
  const previous = requestChains.get(provider) ?? Promise.resolve();
  const turn = previous.then(async () => {
    const wait = (lastRequestStart.get(provider) ?? 0) + (MIN_INTERVAL_MS[provider] ?? 0) - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestStart.set(provider, Date.now());
  });
  requestChains.set(provider, turn.catch(() => undefined));
  return turn;
}

function retryDelayMs(response: Response, attempt: number): number {
  const seconds = Number(response.headers.get("retry-after")?.trim());
  if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(1_000, seconds * 1_000));
  return Math.min(MAX_RETRY_DELAY_MS, 2_000 * 2 ** attempt);
}

export async function getJsonPaced<T>(provider: string, url: URL): Promise<DataSourceResult<T>> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await waitForTurn(provider);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { headers: { accept: "application/json" }, signal: controller.signal });
      if (!response.ok) {
        if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
          await sleep(retryDelayMs(response, attempt));
          continue;
        }
        if (response.status === 429) throw new ProviderRateLimitError(provider);
        throw new Error(`${provider} returned HTTP ${response.status}.`);
      }
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BYTES) throw new Error(`${provider} response exceeded the size limit.`);
      let data: T;
      try { data = JSON.parse(body) as T; } catch { throw new Error(`${provider} returned an invalid JSON response.`); }
      return {
        provider,
        sourceUrl: url.toString(),
        retrievedAt: new Date().toISOString(),
        contentHash: createHash("sha256").update(body).digest("hex"),
        data,
      };
    } catch (error) {
      lastError = error;
      const retryable = error instanceof TypeError ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
      if (!retryable || attempt >= MAX_RETRIES) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new Error(`${provider} request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
        }
        throw error;
      }
      await sleep(1_000 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${provider} request failed.`);
}

// ---------- DeFiLlama: token prices ----------

const CHAIN_PATTERN = /^[a-z0-9_-]{2,40}$/i;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

export function coinKey(chain: string, tokenAddress: string): string {
  if (!CHAIN_PATTERN.test(chain) || !ADDRESS_PATTERN.test(tokenAddress)) throw new Error("Invalid chain or token address.");
  return `${chain.toLowerCase()}:${tokenAddress}`;
}

type CoinPriceEntry = { price?: number; symbol?: string; timestamp?: number; confidence?: number };

function findCoinEntry(coins: unknown, key: string): CoinPriceEntry | null {
  if (!coins || typeof coins !== "object") return null;
  const wanted = key.toLowerCase();
  for (const [name, value] of Object.entries(coins as Record<string, unknown>)) {
    if (name.toLowerCase() === wanted && value && typeof value === "object") return value as CoinPriceEntry;
  }
  return null;
}

/** Pure: read one token's price at a requested time from a DeFiLlama /prices/historical response. */
export function parseHistoricalCoinPrice(response: unknown, key: string, observedAtMs: number) {
  const entry = findCoinEntry((response as { coins?: unknown } | null)?.coins, key);
  const price = Number(entry?.price);
  const stamp = Number(entry?.timestamp) * 1_000;
  if (!entry || !Number.isFinite(price) || price <= 0 || !Number.isFinite(stamp)) {
    throw new Error("DeFiLlama did not return a usable price for this token.");
  }
  if (Math.abs(stamp - observedAtMs) > MAX_PRICE_TIME_GAP_MS) {
    throw new Error("DeFiLlama's nearest price is too far from the observation time.");
  }
  return {
    price,
    symbol: typeof entry.symbol === "string" ? entry.symbol : null,
    confidence: typeof entry.confidence === "number" ? entry.confidence : null,
    coin_key: key,
    historical_observation_time: new Date(stamp).toISOString(),
    requested_observation_time: new Date(observedAtMs).toISOString(),
  };
}

export async function defiLlamaCoinPriceAt(chain: string, tokenAddress: string, observedAtMs: number) {
  if (!Number.isFinite(observedAtMs) || observedAtMs > Date.now()) throw new Error("Invalid or future observation time.");
  const key = coinKey(chain, tokenAddress);
  const url = new URL(`https://coins.llama.fi/prices/historical/${Math.floor(observedAtMs / 1000)}/${key}`);
  url.searchParams.set("searchWidth", "1h");
  const result = await getJsonPaced<unknown>("defillama", url);
  return { ...result, data: parseHistoricalCoinPrice(result.data, key, observedAtMs) };
}

/**
 * Deep audit D4: DeFiLlama's price for a CoinGecko coin id at a time, the second source for CoinGecko price markets.
 * Null when DeFiLlama has no usable price near that time for the coin (not covered); throws when it can't be reached.
 */
export async function defiLlamaCoingeckoPriceAt(coinId: string, observedAtMs: number): Promise<{ price: number; sourceUrl: string } | null> {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(coinId)) return null;
  if (!Number.isFinite(observedAtMs) || observedAtMs > Date.now()) throw new Error("Invalid or future observation time.");
  const key = `coingecko:${coinId}`;
  const url = new URL(`https://coins.llama.fi/prices/historical/${Math.floor(observedAtMs / 1000)}/${key}`);
  url.searchParams.set("searchWidth", "1h");
  const result = await getJsonPaced<unknown>("defillama", url);
  try {
    return { price: parseHistoricalCoinPrice(result.data, key, observedAtMs).price, sourceUrl: result.sourceUrl };
  } catch {
    return null;
  }
}

// ---------- DeFiLlama: protocols (RWA total, protocol value and growth) ----------

export type ProtocolSummary = {
  rwa_total_tvl: number;
  rwa_protocol_count: number;
  slug?: string;
  name?: string;
  tvl?: number;
  change_1d?: number | null;
  change_7d?: number | null;
};

/** Pure: total value locked across every protocol DeFiLlama files under the RWA category, plus one protocol if asked. */
/** Pure: up to eight listed protocols whose slug shares the first word of the wanted one, with their value locked. */
export function similarProtocolSlugs(list: unknown, slug: string | undefined): string {
  const word = String(slug ?? "").split("-")[0]?.toLowerCase();
  if (!word || !Array.isArray(list)) return "none";
  const matches = list
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .filter((item) => typeof item.slug === "string" && item.slug.toLowerCase().includes(word))
    .slice(0, 8)
    .map((item) => `${String(item.slug)} (${Number(item.tvl)})`);
  return matches.length > 0 ? matches.join(", ") : "none";
}

export function summarizeProtocols(list: unknown, slug?: string): ProtocolSummary {
  if (!Array.isArray(list)) throw new Error("DeFiLlama returned an unexpected protocol list.");
  let total = 0;
  let count = 0;
  let found: Record<string, unknown> | null = null;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const protocol = item as Record<string, unknown>;
    const tvl = Number(protocol.tvl);
    if (protocol.category === "RWA" && Number.isFinite(tvl)) {
      total += tvl;
      count += 1;
    }
    if (slug && protocol.slug === slug) found = protocol;
  }
  if (count === 0) throw new Error("DeFiLlama returned no RWA protocols.");
  const summary: ProtocolSummary = { rwa_total_tvl: total, rwa_protocol_count: count };
  if (slug) {
    if (!found) throw new Error("DeFiLlama did not list this protocol.");
    const tvl = Number(found.tvl);
    if (!Number.isFinite(tvl)) throw new Error("DeFiLlama did not report a value locked for this protocol.");
    const change = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
    summary.slug = slug;
    summary.name = typeof found.name === "string" ? found.name : slug;
    summary.tvl = tvl;
    summary.change_1d = change(found.change_1d);
    summary.change_7d = change(found.change_7d);
  }
  return summary;
}

export async function defiLlamaRwaOverview(slug?: string) {
  if (slug !== undefined && !/^[a-z0-9_-]+$/i.test(slug)) throw new Error("Invalid protocol slug.");
  const result = await getJsonPaced<unknown>("defillama", new URL("https://api.llama.fi/protocols"));
  return { ...result, data: summarizeProtocols(result.data, slug) };
}

// ---------- DeFiLlama yields: one pool's APY (savings and staking rates) ----------

const POOL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PoolApyReading = { pool_apy: number; pool_id: string; observed_at: string; points: number };

/**
 * Pure: the newest daily APY DeFiLlama filed for a pool at or before a time. DeFiLlama's yields chart has one point a
 * day per pool (percent, e.g. 3.8 for 3.8%); a point older than three days is refused as stale.
 */
export function pickPoolApy(chart: unknown, poolId: string, atMs: number): PoolApyReading {
  const points = Array.isArray(chart) ? chart : Array.isArray((chart as { data?: unknown })?.data) ? (chart as { data: unknown[] }).data : null;
  if (!points) throw new Error("DeFiLlama returned an unexpected yields chart.");
  let best: { at: number; apy: number } | null = null;
  for (const point of points) {
    if (!point || typeof point !== "object") continue;
    const at = Date.parse(String((point as { timestamp?: unknown }).timestamp ?? ""));
    const apy = Number((point as { apy?: unknown }).apy);
    if (!Number.isFinite(at) || !Number.isFinite(apy) || at > atMs) continue;
    if (!best || at > best.at) best = { at, apy };
  }
  if (!best) throw new Error("DeFiLlama has no yield reading for this pool before the observation time.");
  if (atMs - best.at > 3 * 86_400_000) throw new Error("DeFiLlama's newest yield reading for this pool is more than three days old.");
  return { pool_apy: Number(best.apy.toFixed(4)), pool_id: poolId, observed_at: new Date(best.at).toISOString(), points: points.length };
}

export async function defiLlamaPoolApy(poolId: string, atMs: number = Date.now()) {
  if (!POOL_ID.test(poolId)) throw new Error("Invalid DeFiLlama pool id.");
  const result = await getJsonPaced<unknown>("defillama", new URL(`https://yields.llama.fi/chart/${poolId}`));
  return { ...result, data: pickPoolApy(result.data, poolId, Math.min(atMs, Date.now())) };
}

// ---------- DeFiLlama: current values used to set price-relative targets ----------

export type DefiLlamaSpotRequest = {
  id: string;
  metric: string;
  chain?: string;
  tokenAddress?: string;
  protocol?: string;
  poolId?: string;
};

/** One batch price call plus at most one protocol-list call cover every template that needs a current value. */
export async function fetchDefiLlamaSpots(requests: DefiLlamaSpotRequest[]): Promise<Map<string, number>> {
  const spots = new Map<string, number>();
  const priced = requests.filter((request) => request.metric === "price" && request.chain && request.tokenAddress);
  if (priced.length > 0) {
    const keys = [...new Set(priced.map((request) => coinKey(request.chain!, request.tokenAddress!)))];
    const result = await getJsonPaced<{ coins?: unknown }>("defillama", new URL(`https://coins.llama.fi/prices/current/${keys.join(",")}`));
    for (const request of priced) {
      const entry = findCoinEntry(result.data.coins, coinKey(request.chain!, request.tokenAddress!));
      const price = Number(entry?.price);
      if (Number.isFinite(price) && price > 0) spots.set(request.id, price);
    }
  }
  // One protocol's value locked (owner, 24 Dec 2026): read from DeFiLlama's own protocol figure, the same one the
  // evidence collector settles on. The protocol list gave Ondo's value as 0, so its markets were never made.
  for (const request of requests.filter((item) => item.metric === "tvl" && item.protocol)) {
    try {
      if (!/^[a-z0-9_-]+$/i.test(request.protocol!)) throw new Error("Invalid protocol slug.");
      const result = await getJsonPaced<unknown>("defillama", new URL(`https://api.llama.fi/tvl/${encodeURIComponent(request.protocol!)}`));
      const value = Number(result.data);
      if (Number.isFinite(value) && value > 0) spots.set(request.id, value);
      else console.log(`DeFiLlama ${request.protocol}: value locked is ${String(result.data).slice(0, 60)}; template ${request.id} skipped.`);
    } catch (error) {
      console.log(`DeFiLlama ${request.protocol}: ${error instanceof Error ? error.message : "unknown error"}; template ${request.id} skipped.`);
    }
  }
  const protocolRequests = requests.filter((request) => request.metric === "rwa_total_tvl");
  if (protocolRequests.length > 0) {
    const result = await getJsonPaced<unknown>("defillama", new URL("https://api.llama.fi/protocols"));
    for (const request of protocolRequests) {
      try {
        const summary = summarizeProtocols(result.data, request.metric === "tvl" ? request.protocol : undefined);
        const value = request.metric === "tvl" ? summary.tvl : summary.rwa_total_tvl;
        if (value !== undefined && Number.isFinite(value) && value > 0) spots.set(request.id, value);
        else console.log(`DeFiLlama ${request.protocol ?? "RWA total"}: value locked is ${value}; template ${request.id} skipped.`);
      } catch (error) {
        // This template gets no current value and is skipped for the run. The log names close matches, so a renamed
        // protocol can be found (owner, 23 Dec 2026: the generator's run log).
        console.log(`DeFiLlama ${request.protocol}: ${error instanceof Error ? error.message : "unknown error"} Close matches: ${similarProtocolSlugs(result.data, request.protocol)}.`);
      }
    }
  }
  for (const request of requests.filter((item) => item.metric === "pool_apy" && item.poolId)) {
    try {
      const reading = await defiLlamaPoolApy(request.poolId!);
      if (reading.data.pool_apy > 0) spots.set(request.id, reading.data.pool_apy);
    } catch {
      // No current rate: this template is skipped for the run.
    }
  }
  return spots;
}

// ---------- DexScreener ----------

type DexPair = {
  chainId?: string; dexId?: string; pairAddress?: string;
  baseToken?: { address?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  priceUsd?: string | number;
  liquidity?: { usd?: number };
  volume?: { h24?: number };
  txns?: { h24?: { buys?: number; sells?: number } };
  priceChange?: { h24?: number };
};

/**
 * Pure: choose the deepest pool where the token is the base token (so priceUsd is the token's own price),
 * and refuse pools below the liquidity minimum.
 */
export function pickBestDexScreenerPair(pairs: unknown, tokenAddress: string, minLiquidityUsd: number = DEFAULT_MIN_LIQUIDITY_USD) {
  if (!Array.isArray(pairs)) throw new Error("DexScreener returned an unexpected pair list.");
  const wanted = tokenAddress.toLowerCase();
  const eligible = (pairs as DexPair[])
    .filter((pair) => pair?.baseToken?.address?.toLowerCase() === wanted)
    .filter((pair) => Number.isFinite(Number(pair.liquidity?.usd)) && Number(pair.liquidity?.usd) >= minLiquidityUsd)
    .filter((pair) => Number.isFinite(Number(pair.priceUsd)) && Number(pair.priceUsd) > 0)
    .sort((a, b) => Number(b.liquidity?.usd) - Number(a.liquidity?.usd));
  const best = eligible[0];
  if (!best) throw new Error(`DexScreener has no pool for this token with at least ${minLiquidityUsd} USD of liquidity.`);
  const buys = Number(best.txns?.h24?.buys ?? 0);
  const sells = Number(best.txns?.h24?.sells ?? 0);
  const change = Number(best.priceChange?.h24);
  return {
    priceUsd: Number(best.priceUsd),
    liquidity: { usd: Number(best.liquidity?.usd) },
    volume: { h24: Number(best.volume?.h24 ?? 0) },
    txns: { h24: (Number.isFinite(buys) ? buys : 0) + (Number.isFinite(sells) ? sells : 0) },
    priceChange: { h24: Number.isFinite(change) ? change : null },
    dexId: best.dexId ?? null,
    chainId: best.chainId ?? null,
    pairAddress: best.pairAddress ?? null,
    baseSymbol: best.baseToken?.symbol ?? null,
    quoteSymbol: best.quoteToken?.symbol ?? null,
    eligiblePoolCount: eligible.length,
    minLiquidityUsd,
  };
}

export function dexScreenerMinLiquidityUsd(): number {
  const configured = Number(process.env.RWA_DEXSCREENER_MIN_LIQUIDITY_USD);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MIN_LIQUIDITY_USD;
}

export async function dexscreenerBestPair(chain: string, tokenAddress: string) {
  if (!CHAIN_PATTERN.test(chain) || !ADDRESS_PATTERN.test(tokenAddress)) throw new Error("Invalid chain or token address.");
  const result = await getJsonPaced<unknown>("dexscreener", new URL(`https://api.dexscreener.com/token-pairs/v1/${encodeURIComponent(chain.toLowerCase())}/${tokenAddress}`));
  return { ...result, data: pickBestDexScreenerPair(result.data, tokenAddress, dexScreenerMinLiquidityUsd()) };
}
