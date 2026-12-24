import { fetchAssetClawHistoryTrend, fetchAssetClawMainPools, fetchAssetClawTrend, fetchAssetClawUsdCandleTrend } from "./assetClaw.js";
import { loadCurrentTemplateKeys } from "./currentTemplates.js";
import { DATA_FEEDS, type DataFeed } from "./dataFeedCatalog.js";

/**
 * The last day of a market's real data, for the card's chart: CoinGecko (price,
 * volume, market cap or supply, with our own key) and AssetClaw (Asset Chain tokens, in US dollars). Cached for
 * an hour per series, so the chart stays current while the free CoinGecko plan is not used up by people browsing.
 * Display only; never used to resolve.
 */
export type Trend = { trend: number[]; change24h: number | null };

const CACHE_MS = 60 * 60_000;
const FAILED_CACHE_MS = 5 * 60_000;
const MAX_POINTS = 48;
const cache = new Map<string, { at: number; value: Promise<Trend | null>; failed?: boolean }>();

/** Pure: which CoinGecko series a market metric draws. */
export function coingeckoSeries(metric: string): "prices" | "total_volumes" | "market_caps" | "supply" {
  if (/total_volume/.test(metric)) return "total_volumes";
  if (/circulating_supply|total_supply/.test(metric)) return "supply";
  if (/market_cap/.test(metric)) return "market_caps";
  return "prices";
}

const VS_CURRENCIES = new Set(["usd", "btc", "eth", "xau"]);

/**
 * Pure: the currency a CoinGecko market metric is priced in ("market_data.current_price.btc" is in bitcoin), so the
 * chart is drawn in the same unit as the market: ETH priced in BTC gets the ETH/BTC chart, not ETH/USD.
 */
export function coingeckoVsCurrency(metric: string): string {
  const unit = /\.([a-z]{3})$/.exec(metric.trim().toLowerCase())?.[1] ?? "usd";
  return VS_CURRENCIES.has(unit) ? unit : "usd";
}

/** Pure: about MAX_POINTS evenly spaced values, always ending on the latest one. */
export function thin(values: number[]): number[] {
  if (values.length <= MAX_POINTS) return values;
  const stride = Math.ceil(values.length / MAX_POINTS);
  const picked = values.filter((_value, index) => index % stride === 0);
  if (picked.at(-1) !== values.at(-1)) picked.push(values.at(-1)!);
  return picked.slice(-MAX_POINTS);
}

/** Pure: the chart from a CoinGecko market_chart response. */
export function trendFromCoinGecko(data: unknown, metric: string): Trend | null {
  const body = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const series = (name: string) => (Array.isArray(body[name]) ? body[name] as unknown[] : [])
    .map((row) => (Array.isArray(row) ? Number(row[1]) : Number.NaN));
  const kind = coingeckoSeries(metric);
  let values: number[];
  if (kind === "supply") {
    const caps = series("market_caps");
    const prices = series("prices");
    values = caps.map((cap, index) => (prices[index] > 0 ? cap / prices[index] : Number.NaN));
  } else {
    values = series(kind);
  }
  values = values.filter((value) => Number.isFinite(value) && value > 0);
  if (values.length < 2) return null;
  const change = values[0] > 0 ? ((values.at(-1)! - values[0]) / values[0]) * 100 : null;
  return { trend: thin(values), change24h: change === null ? null : Number(change.toFixed(2)) };
}

async function coingeckoTrend(coinId: string, metric: string): Promise<Trend | null> {
  const key = process.env.COINGECKO_API_KEY?.trim();
  const plan = (process.env.COINGECKO_API_PLAN || "demo").trim().toLowerCase();
  const base = plan === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const vs = coingeckoVsCurrency(metric);
  const response = await fetch(`${base}/coins/${encodeURIComponent(coinId)}/market_chart?vs_currency=${vs}&days=1`, {
    headers: key ? { [plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: key } : {},
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  return trendFromCoinGecko(await response.json(), metric);
}

let assetClawTokens: { at: number; tokens: Promise<Set<string>> } | null = null;
const ALLOWED_TOKENS_MS = 10 * 60_000;

/**
 * Only tokens our own AssetClaw markets use may be read, so the endpoint cannot spend our key on anything else: the
 * tokens in the current templates, and the tokens of approved AssetClaw markets (the bot also lists Asset Chain
 * tokens it discovers, which are in no template). Refreshed every 10 minutes.
 */
function allowedAssetClawTokens(): Promise<Set<string>> {
  if (assetClawTokens && Date.now() - assetClawTokens.at < ALLOWED_TOKENS_MS) return assetClawTokens.tokens;
  const tokens = (async () => {
    const allowed = new Set<string>();
    for (const template of loadCurrentTemplateKeys() ?? []) {
      if (template.sourceId.trim().toLowerCase() !== "assetclaw") continue;
      const address = template.query.tokenAddress;
      if (typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address)) allowed.add(address.toLowerCase());
    }
    try {
      // Loaded here, so the pure helpers in this file can be tested without a database.
      const { database } = await import("../config/database.js");
      const listed = await database.query<{ token: string | null }>(
        `SELECT DISTINCT lower("resolutionRule"->'query'->>'tokenAddress') AS token FROM market_proposals
         WHERE status = 'APPROVED' AND lower("resolutionRule"->>'sourceId') = 'assetclaw'`,
      );
      for (const row of listed.rows) if (row.token && /^0x[0-9a-f]{40}$/.test(row.token)) allowed.add(row.token);
    } catch (error) {
      console.warn("Card chart: could not read the tokens of listed AssetClaw markets:", error instanceof Error ? error.message : "Unknown error");
    }
    return allowed;
  })();
  assetClawTokens = { at: Date.now(), tokens };
  return tokens;
}

/**
 * AssetClaw's own US dollar chart for the token first (its integration outline, 14 Dec 2026); then its hourly price
 * snapshots; then the main pool's candles.
 */
async function assetClawTrend(token: string): Promise<Trend | null> {
  try {
    const fromCandles = await fetchAssetClawUsdCandleTrend(token, Date.now());
    if (fromCandles) return fromCandles;
  } catch (error) {
    console.warn(`Card chart: AssetClaw dollar candles for ${token} failed, trying its price history:`, error instanceof Error ? error.message : "Unknown error");
  }
  try {
    const fromHistory = await fetchAssetClawHistoryTrend(token, Date.now());
    if (fromHistory) return fromHistory;
  } catch (error) {
    console.warn(`Card chart: AssetClaw history for ${token} failed, trying the pool candles:`, error instanceof Error ? error.message : "Unknown error");
  }
  const pools = await fetchAssetClawMainPools([token]);
  const pool = pools.get(token);
  if (!pool) throw new Error(`AssetClaw lists no pool for token ${token}.`);
  return fetchAssetClawTrend(token, pool, Date.now());
}

export type TrendRequest =
  | { source: "coingecko"; coinId: string; metric: string }
  | { source: "assetclaw"; token: string }
  | { source: "feed"; sourceId: string; metric: string; query: Record<string, string> };

/**
 * Owner's request (24 Dec 2026): RWA and Economics cards draw the same mini chart as crypto cards. Their history is
 * the readings Asset Oracle Data already keeps (data_feed_values), so the chart costs no provider request: a market
 * gets one when an Asset Oracle Data feed reads the same provider, figure and query.
 */
export const FEED_CHART_SOURCES = new Set(["defillama", "exchangerate", "fred", "world-bank", "coinmarketcap-rwa", "rwapipe"]);
/** How far back a feed chart reaches: a week holds enough of the daily series (exchange rates, FRED) to draw a line. */
export const FEED_CHART_DAYS = 7;
const FEED_CACHE_MS = 10 * 60_000;

/** Pure: the Asset Oracle Data feed that reads the same figure as a market, or null. Extra market query keys are ignored. */
export function feedForMarket(
  request: { sourceId: string; metric: string; query: Record<string, string> },
  feeds: readonly DataFeed[] = DATA_FEEDS,
): DataFeed | null {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  return feeds.find((feed) => same(feed.sourceId, request.sourceId) && feed.metric === request.metric &&
    Object.entries(feed.query).every(([key, value]) => typeof request.query[key] === "string" && same(request.query[key], value))) ?? null;
}

/** Pure: a chart from stored readings (any order), oldest first, or null with fewer than two. */
export function trendFromReadings(readings: { value: number; observedAt: string | Date }[]): Trend | null {
  const values = [...readings]
    .map((reading) => ({ value: Number(reading.value), at: new Date(reading.observedAt).getTime() }))
    .filter((reading) => Number.isFinite(reading.value) && Number.isFinite(reading.at))
    .sort((a, b) => a.at - b.at)
    .map((reading) => reading.value);
  if (values.length < 2) return null;
  const change = values[0] !== 0 ? ((values.at(-1)! - values[0]) / Math.abs(values[0])) * 100 : null;
  return { trend: thin(values), change24h: change === null ? null : Number(change.toFixed(2)) };
}

async function feedTrend(feed: DataFeed): Promise<Trend | null> {
  // Loaded here, so the pure helpers in this file can be tested without a database.
  const { dataHistory } = await import("./dataFeedStore.js");
  const to = new Date();
  const from = new Date(to.getTime() - FEED_CHART_DAYS * 86_400_000);
  const readings = await dataHistory(feed.id, from, to, 500);
  return trendFromReadings(readings);
}

/** Pure: a valid request from query parameters, or null. */
export function parseTrendRequest(query: Record<string, unknown>): TrendRequest | null {
  const source = String(query.source ?? "").trim().toLowerCase();
  if (source === "coingecko") {
    const coinId = String(query.coinId ?? "").trim().toLowerCase();
    const metric = String(query.metric ?? "").trim();
    if (!/^[a-z0-9-]{1,100}$/.test(coinId) || metric.length > 120) return null;
    return { source, coinId, metric };
  }
  if (source === "assetclaw") {
    const token = String(query.token ?? "").trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(token)) return null;
    return { source, token };
  }
  if (source === "feed") {
    // The market's own provider, figure and query (as "q.<key>" parameters), matched to an Asset Oracle Data feed.
    const sourceId = String(query.sourceId ?? "").trim().toLowerCase();
    const metric = String(query.metric ?? "").trim();
    if (!FEED_CHART_SOURCES.has(sourceId) || !metric || metric.length > 120) return null;
    // Only plain query keys are kept (a market's query also carries words the feed does not read); the match needs
    // every key of the feed's own query, so a key dropped here can only mean no chart.
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(query)) {
      if (!key.startsWith("q.") || Object.keys(fields).length >= 12) continue;
      const name = key.slice(2);
      if (/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) && typeof value === "string" && value.length <= 120) fields[name] = value;
    }
    return { source, sourceId, metric, query: fields };
  }
  return null;
}

/** The AssetClaw tokens our own markets use (the live price stream follows these). */
export async function listAllowedAssetClawTokens(): Promise<string[]> {
  return [...(await allowedAssetClawTokens())];
}

/** Whether the card endpoints may read this AssetClaw token (one our own markets use). */
export async function isAllowedAssetClawToken(token: string): Promise<boolean> {
  return (await allowedAssetClawTokens()).has(token.toLowerCase());
}

export async function getMarketTrend(request: TrendRequest): Promise<Trend | null> {
  if (request.source === "assetclaw" && !(await allowedAssetClawTokens()).has(request.token)) {
    console.warn(`Card chart: AssetClaw token ${request.token} is not in the current market templates.`);
    return null;
  }
  const feed = request.source === "feed" ? feedForMarket(request) : null;
  if (request.source === "feed" && !feed) return null;
  const key = request.source === "coingecko"
    ? `cg:${request.coinId}:${coingeckoSeries(request.metric)}:${coingeckoVsCurrency(request.metric)}`
    : request.source === "assetclaw" ? `ac:${request.token}` : `feed:${feed!.id}`;
  const now = Date.now();
  const known = cache.get(key);
  const keepMs = known?.failed ? FAILED_CACHE_MS : request.source === "feed" ? FEED_CACHE_MS : CACHE_MS;
  if (known && now - known.at < keepMs) return known.value;
  const value = (request.source === "coingecko" ? coingeckoTrend(request.coinId, request.metric)
    : request.source === "assetclaw" ? assetClawTrend(request.token) : feedTrend(feed!))
    .catch((error) => {
      // Shown in the server log, so a missing chart has a reason (a missing key, no pool, AssetClaw down…).
      console.warn(`Card chart for ${key} failed:`, error instanceof Error ? error.message : "Unknown error");
      return null;
    });
  const entry: { at: number; value: Promise<Trend | null>; failed?: boolean } = { at: now, value };
  cache.set(key, entry);
  void value.then((result) => { if (!result) entry.failed = true; });
  if (cache.size > 500) {
    for (const [cacheKey, cached] of cache) {
      if (now - cached.at > CACHE_MS) cache.delete(cacheKey);
    }
    while (cache.size > 500) cache.delete(cache.keys().next().value!);
  }
  return value;
}
