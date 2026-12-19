import { createHash } from "node:crypto";
import { supplyFromMarketCap } from "./coinQuote.js";

export type DataSourceResult<T = unknown> = {
  provider: string;
  sourceUrl: string;
  retrievedAt: string;
  contentHash: string;
  data: T;
};

const PROVIDER_REQUEST_TIMEOUT_MS = 20_000;
const PROVIDER_REQUEST_RETRIES = 1;
const GDELT_RATE_LIMIT_RETRIES = 2;
const GDELT_MIN_REQUEST_INTERVAL_MS = 5_000;
const MAX_RATE_LIMIT_RETRY_DELAY_MS = 10_000;

export class ProviderRateLimitError extends Error {
  readonly status = 429;
  constructor(provider: string) {
    super(`${provider} returned HTTP 429.`);
    this.name = "ProviderRateLimitError";
  }
}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after")?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const retryAt = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(retryAfter);
    if (Number.isFinite(retryAt)) {
      return Math.min(MAX_RATE_LIMIT_RETRY_DELAY_MS, Math.max(GDELT_MIN_REQUEST_INTERVAL_MS, retryAt - Date.now()));
    }
  }
  return Math.min(MAX_RATE_LIMIT_RETRY_DELAY_MS, Math.max(GDELT_MIN_REQUEST_INTERVAL_MS, 1_000 * 2 ** attempt));
}

function isRetryableNetworkError(error: unknown): boolean {
  return error instanceof TypeError ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

async function getJson<T>(provider: string, url: URL, headers: Record<string, string> = {}): Promise<DataSourceResult<T>> {
  let lastError: unknown;
  const maxRetries = provider === "gdelt" ? GDELT_RATE_LIMIT_RETRIES : PROVIDER_REQUEST_RETRIES;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROVIDER_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: controller.signal });
      const contentLength = Number(response.headers.get("content-length") || 0);
      if (contentLength > 5000000) throw new Error(`${provider} response exceeded the 5 MB limit.`);
      if (!response.ok) {
        const retryLimit = response.status === 429 && provider === "gdelt" ? GDELT_RATE_LIMIT_RETRIES : PROVIDER_REQUEST_RETRIES;
        if ((response.status === 429 || response.status >= 500) && attempt < retryLimit) {
          const delay = response.status === 429
            ? retryDelayMs(response, attempt)
            : Math.min(MAX_RATE_LIMIT_RETRY_DELAY_MS, 750 * 2 ** attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        if (response.status === 429) throw new ProviderRateLimitError(provider);
        throw new Error(`${provider} returned HTTP ${response.status}.`);
      }
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > 5000000) throw new Error(`${provider} response exceeded the 5 MB limit.`);
      let data: T;
      try { data = JSON.parse(body) as T; } catch { throw new Error(`${provider} returned an invalid JSON response.`); }
      const safeUrl = new URL(url);
      for (const key of [...safeUrl.searchParams.keys()]) {
        if (["api_key", "x_cg_demo_api_key", "x_cg_pro_api_key", "api_token", "token", "key"].includes(key.toLowerCase())) safeUrl.searchParams.set(key, "[REDACTED]");
      }
      return { provider, sourceUrl: safeUrl.toString(), retrievedAt: new Date().toISOString(), contentHash: createHash("sha256").update(body).digest("hex"), data };
    } catch (error) {
      lastError = error;
      if (!isRetryableNetworkError(error) || attempt >= maxRetries) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new Error(`${provider} request timed out after ${PROVIDER_REQUEST_TIMEOUT_MS / 1000} seconds per attempt; ${attempt} retry attempt(s) exhausted.`);
        }
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 750));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${provider} request failed.`);
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function dexscreenerSearch(query: string) {
  if (!query.trim() || query.length > 120) throw new Error("Invalid token search query.");
  const url = new URL("https://api.dexscreener.com/latest/dex/search");
  url.searchParams.set("q", query.trim());
  return getJson("dexscreener", url);
}

export function dexscreenerTokenPairs(chain: string, address: string) {
  if (!/^[a-z0-9-]+$/i.test(chain) || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Invalid chain or token address.");
  return getJson("dexscreener", new URL(`https://api.dexscreener.com/token-pairs/v1/${encodeURIComponent(chain)}/${address}`));
}

export function defiLlamaProtocolTvl(slug: string) {
  if (!/^[a-z0-9_-]+$/i.test(slug)) throw new Error("Invalid protocol slug.");
  return getJson("defillama", new URL(`https://api.llama.fi/tvl/${encodeURIComponent(slug)}`));
}

export function defiLlamaHistoricalChainTvl(chain: string) {
  if (!/^[a-z0-9 _-]+$/i.test(chain)) throw new Error("Invalid chain name.");
  return getJson("defillama", new URL(`https://api.llama.fi/v2/historicalChainTvl/${encodeURIComponent(chain)}`));
}

export function defiLlamaProtocols() {
  return getJson("defillama", new URL("https://api.llama.fi/protocols"));
}

export function defiLlamaDexOverview() {
  return getJson("defillama", new URL("https://api.llama.fi/overview/dexs"));
}

/** Readings needed for a 24-hour average (CoinGecko gives hourly points for ranges over a day). */
export const MIN_AVERAGE_POINTS = 18;

export async function coingeckoHistoricalPrice(
  coinId: string,
  vsCurrency: string,
  observationTime: string,
  options: { averageWindowMs?: number } = {},
) {
  if (!/^[a-z0-9-]{1,100}$/i.test(coinId) || !/^[a-z0-9-]{2,12}$/i.test(vsCurrency)) {
    throw new Error("Invalid CoinGecko coin ID or quote currency.");
  }
  const observedAt = Date.parse(observationTime);
  if (!Number.isFinite(observedAt) || observedAt > Date.now()) throw new Error("Invalid or future CoinGecko observation time.");
  const plan = (process.env.COINGECKO_API_PLAN || "demo").trim().toLowerCase();
  if (plan !== "demo" && plan !== "pro") throw new Error("COINGECKO_API_PLAN must be demo or pro.");
  const base = plan === "pro" ? "https://pro-api.coingecko.com/api/v3/coins/" : "https://api.coingecko.com/api/v3/coins/";
  const url = new URL(`${encodeURIComponent(coinId)}/market_chart/range`, base);
  url.searchParams.set("vs_currency", vsCurrency.toLowerCase());
  const windowMs = options.averageWindowMs ?? 0;
  url.searchParams.set("from", String(Math.floor((observedAt - windowMs - 60 * 60_000) / 1000)));
  url.searchParams.set("to", String(Math.ceil((observedAt + 60_000) / 1000)));
  const result = await getJson<{ prices?: [number, number][]; market_caps?: [number, number][]; total_volumes?: [number, number][] }>("coingecko", url,
    { [plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: requiredEnv("COINGECKO_API_KEY") });
  const point = (result.data.prices ?? [])
    .filter((item) => Array.isArray(item) && Number.isFinite(item[0]) && Number.isFinite(item[1]) && item[0] <= observedAt)
    .sort((a, b) => b[0] - a[0])[0];
  if (!point || observedAt - point[0] > 65 * 60_000) {
    throw new Error("CoinGecko did not return a sufficiently close historical price at or before the configured observation time.");
  }
  // The same response carries market cap and 24-hour volume, so supply and volume markets cost no extra request.
  const latestBefore = (series?: [number, number][]): number | undefined =>
    (series ?? [])
      .filter((item) => Array.isArray(item) && Number.isFinite(item[0]) && Number.isFinite(item[1]) && item[1] > 0 &&
        item[0] <= observedAt && observedAt - item[0] <= 65 * 60_000)
      .sort((a, b) => b[0] - a[0])[0]?.[1];
  const currency = vsCurrency.toLowerCase();
  const marketCap = latestBefore(result.data.market_caps);
  const totalVolume = latestBefore(result.data.total_volumes);
  // Coins in circulation at the same data point as the price (market cap / price).
  const capAtPoint = (result.data.market_caps ?? []).find((item) => Array.isArray(item) && item[0] === point[0])?.[1];
  const supply = capAtPoint !== undefined ? supplyFromMarketCap(capAtPoint, point[1]) : null;
  // The average of every price in the window: a pump for a few minutes barely moves it.
  let averagePrice: number | undefined;
  if (windowMs > 0) {
    const inWindow = (result.data.prices ?? [])
      .filter((item) => Array.isArray(item) && Number.isFinite(item[0]) && Number.isFinite(item[1]) && item[1] > 0 &&
        item[0] <= observedAt && item[0] >= observedAt - windowMs)
      .map((item) => item[1]);
    if (inWindow.length < MIN_AVERAGE_POINTS) {
      throw new Error(`CoinGecko returned ${inWindow.length} prices for the averaging window; at least ${MIN_AVERAGE_POINTS} are needed.`);
    }
    averagePrice = inWindow.reduce((sum, value) => sum + value, 0) / inWindow.length;
  }
  return {
    ...result,
    data: {
      market_data: {
        current_price: { [currency]: point[1] },
        ...(marketCap !== undefined ? { market_cap: { [currency]: marketCap } } : {}),
        ...(totalVolume !== undefined ? { total_volume: { [currency]: totalVolume } } : {}),
        ...(averagePrice !== undefined ? { average_price_24h: { [currency]: averagePrice } } : {}),
        ...(supply !== null ? { circulating_supply: { [currency]: supply } } : {}),
      },
      historical_observation_time: new Date(point[0]).toISOString(),
      requested_observation_time: new Date(observedAt).toISOString(),
    },
  };
}

export function coingeckoCoinMarketData(coinId: string, vsCurrency = "usd") {
  if (!/^[a-z0-9-]{1,100}$/i.test(coinId) || !/^[a-z0-9-]{2,12}$/i.test(vsCurrency)) {
    throw new Error("Invalid CoinGecko coin ID or quote currency.");
  }
  const plan = (process.env.COINGECKO_API_PLAN || "demo").trim().toLowerCase();
  if (plan !== "demo" && plan !== "pro") throw new Error("COINGECKO_API_PLAN must be demo or pro.");
  const base = plan === "pro" ? "https://pro-api.coingecko.com/api/v3/coins/" : "https://api.coingecko.com/api/v3/coins/";
  const url = new URL(encodeURIComponent(coinId), base);
  url.searchParams.set("localization", "false");
  url.searchParams.set("tickers", "false");
  url.searchParams.set("market_data", "true");
  url.searchParams.set("community_data", "false");
  url.searchParams.set("developer_data", "false");
  url.searchParams.set("sparkline", "false");
  return getJson("coingecko", url, { [plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: requiredEnv("COINGECKO_API_KEY") });
}

export function coingeckoMarkets(vsCurrency = "usd", page = 1, perPage = 100) {
  if (!/^[a-z0-9-]{2,12}$/i.test(vsCurrency) || !Number.isInteger(page) || page < 1 || page > 1000 ||
      !Number.isInteger(perPage) || perPage < 1 || perPage > 250) throw new Error("Invalid CoinGecko market query.");
  const plan = (process.env.COINGECKO_API_PLAN || "demo").trim().toLowerCase();
  if (plan !== "demo" && plan !== "pro") throw new Error("COINGECKO_API_PLAN must be demo or pro.");
  const url = new URL(plan === "pro" ? "https://pro-api.coingecko.com/api/v3/coins/markets" : "https://api.coingecko.com/api/v3/coins/markets");
  url.searchParams.set("vs_currency", vsCurrency.toLowerCase());
  url.searchParams.set("order", "market_cap_desc");
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("page", String(page));
  url.searchParams.set("sparkline", "false");
  return getJson("coingecko", url, { [plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: requiredEnv("COINGECKO_API_KEY") });
}

/**
 * Asset Oracle Data: a World Bank indicator's most recent published (non-empty) year for one country. Free, no key.
 * Markets keep using worldBankIndicator (a fixed year or range), so a missing year never settles on an older one.
 */
export function worldBankLatest(country: string, indicator: string) {
  if (!/^[A-Z]{2,3}$/i.test(country) || !/^[A-Z0-9._-]+$/i.test(indicator)) throw new Error("Invalid World Bank country or indicator query.");
  const url = new URL(`https://api.worldbank.org/v2/country/${country.toUpperCase()}/indicator/${encodeURIComponent(indicator)}`);
  url.searchParams.set("format", "json");
  url.searchParams.set("mrnev", "1");
  return getJson("world-bank", url);
}

/**
 * imf.org's firewall answers HTTP 403 to requests that carry Node's default User-Agent ("node"), so the IMF reader names
 * itself the way a well-behaved crawler does.
 */
export const IMF_USER_AGENT = "Mozilla/5.0 (compatible; AssetOracle/1.0; +https://assetoracleapp.xyz)";

/** IMF DataMapper (World Economic Outlook figures and projections) for one indicator and country. Free, no key. */
export function imfDataMapper(indicator: string, country: string) {
  if (!/^[A-Z0-9_]{2,40}$/.test(indicator) || !/^[A-Z]{3}$/.test(country)) throw new Error("Invalid IMF indicator or country.");
  return getJson("imf", new URL(`https://www.imf.org/external/datamapper/api/v1/${indicator}/${country}`), { "user-agent": IMF_USER_AGENT });
}

/** FRED: the newest few observations of a series (newest first), so a holiday's missing value can be skipped. */
export function fredRecentObservations(seriesId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(seriesId)) throw new Error("Invalid FRED series ID.");
  const url = new URL("https://api.stlouisfed.org/fred/series/observations");
  url.searchParams.set("series_id", seriesId);
  url.searchParams.set("api_key", requiredEnv("FRED_API_KEY"));
  url.searchParams.set("file_type", "json");
  url.searchParams.set("sort_order", "desc");
  url.searchParams.set("limit", "10");
  return getJson("fred", url);
}

export function worldBankIndicator(country: string, indicator: string, dateRange?: string) {
  if (!/^[A-Z]{2,3}$/i.test(country) || !/^[A-Z0-9._-]+$/i.test(indicator) ||
      (dateRange && !/^\d{4}:\d{4}$/.test(dateRange))) throw new Error("Invalid World Bank country or indicator query.");
  const url = new URL(`https://api.worldbank.org/v2/country/${country.toUpperCase()}/indicator/${encodeURIComponent(indicator)}`);
  url.searchParams.set("format", "json");
  url.searchParams.set("per_page", "100");
  if (dateRange) url.searchParams.set("date", dateRange);
  return getJson("world-bank", url);
}

export function openMeteoHistorical(latitude: number, longitude: number, startDate: string, endDate: string) {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      !validDate(startDate) || !validDate(endDate) || startDate > endDate) {
    throw new Error("Invalid Open-Meteo coordinates or date range.");
  }
  // The archive (ERA5) lags about five days; the last weeks come from the forecast API's past days, which is what
  // one-day weather markets settle on the morning after.
  const recent = Date.parse(`${endDate}T00:00:00Z`) >= Date.now() - 60 * 86_400_000;
  const url = new URL(recent ? "https://api.open-meteo.com/v1/forecast" : "https://archive-api.open-meteo.com/v1/archive");
  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  url.searchParams.set("start_date", startDate);
  url.searchParams.set("end_date", endDate);
  url.searchParams.set("daily", "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum");
  url.searchParams.set("timezone", "UTC");
  return getJson("open-meteo", url);
}

export function sportmonksFixturesByDate(date: string) {
  if (!validDate(date)) throw new Error("Invalid Sportmonks fixture date.");
  const url = new URL(`https://api.sportmonks.com/v3/football/fixtures/date/${date}`);
  // Participant records include team names and their provider-hosted image_path logos.
  // Keep the request read-only; the sports provider allowlist remains disabled.
  url.searchParams.set("include", "participants");
  return getJson("sportmonks", url, { Authorization: requiredEnv("SPORTMONKS_API_TOKEN") });
}

/** Extract only HTTPS team-logo URLs from known football provider response shapes. */
export function extractFootballTeamIdentity(data: unknown): Array<{
  fixtureId: string;
  home: { name: string; logoUrl: string | null };
  away: { name: string; logoUrl: string | null };
}> {
  const root = data && typeof data === "object" ? data as Record<string, unknown> : {};
  const sportmonks = Array.isArray(root.data) ? root.data as Record<string, unknown>[] : [];
  const apiFootballRoot = Array.isArray(root.response) ? root.response as Record<string, unknown>[] : [];
  const fixtures = sportmonks.length ? sportmonks : apiFootballRoot;
  const safeLogo = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.toString() : null;
    } catch { return null; }
  };
  const output: Array<{ fixtureId: string; home: { name: string; logoUrl: string | null }; away: { name: string; logoUrl: string | null } }> = [];
  for (const fixture of fixtures) {
    if (sportmonks.length) {
      const participants = Array.isArray(fixture.participants) ? fixture.participants as Record<string, unknown>[] : [];
      const home = participants.find((team) => team.meta && typeof team.meta === "object" && (team.meta as Record<string, unknown>).location === "home");
      const away = participants.find((team) => team.meta && typeof team.meta === "object" && (team.meta as Record<string, unknown>).location === "away");
      if (!home || !away || typeof home.name !== "string" || typeof away.name !== "string") continue;
      output.push({
        fixtureId: String(fixture.id ?? ""),
        home: { name: home.name, logoUrl: safeLogo(home.image_path) },
        away: { name: away.name, logoUrl: safeLogo(away.image_path) },
      });
    } else {
      const teams = fixture.teams && typeof fixture.teams === "object" ? fixture.teams as Record<string, unknown> : {};
      const home = teams.home && typeof teams.home === "object" ? teams.home as Record<string, unknown> : {};
      const away = teams.away && typeof teams.away === "object" ? teams.away as Record<string, unknown> : {};
      if (typeof home.name !== "string" || typeof away.name !== "string") continue;
      output.push({
        fixtureId: String((fixture.fixture as Record<string, unknown> | undefined)?.id ?? ""),
        home: { name: home.name, logoUrl: safeLogo(home.logo) },
        away: { name: away.name, logoUrl: safeLogo(away.logo) },
      });
    }
  }
  return output;
}

export function apiFootballFixtures(date: string, league?: number, season?: number) {
  if (!validDate(date) || (league !== undefined && (!Number.isInteger(league) || league < 1)) ||
      (season !== undefined && (!Number.isInteger(season) || season < 1900 || season > 2200))) {
    throw new Error("Invalid API-Football fixture query.");
  }
  const url = new URL("https://v3.football.api-sports.io/fixtures");
  url.searchParams.set("date", date);
  if (league !== undefined) url.searchParams.set("league", String(league));
  if (season !== undefined) url.searchParams.set("season", String(season));
  return getJson("api-football", url, { "x-apisports-key": requiredEnv("API_FOOTBALL_API_KEY") });
}

export function fredObservations(seriesId: string, start?: string, end?: string, units?: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(seriesId)) throw new Error("Invalid FRED series ID.");
  if ((start && !validDate(start)) || (end && !validDate(end)) || (start && end && start > end)) throw new Error("Invalid FRED date range.");
  const supportedUnits = ["lin", "chg", "ch1", "pch", "pc1", "pca", "cch", "cca", "log"];
  if (units !== undefined && !supportedUnits.includes(units)) throw new Error("Invalid FRED observation units.");
  const url = new URL("https://api.stlouisfed.org/fred/series/observations");
  url.searchParams.set("series_id", seriesId);
  url.searchParams.set("api_key", requiredEnv("FRED_API_KEY"));
  url.searchParams.set("file_type", "json");
  // Return only the newest published observation, not the API's default oldest-first series.
  url.searchParams.set("sort_order", "desc");
  url.searchParams.set("limit", "1");
  if (units) url.searchParams.set("units", units);
  if (start) url.searchParams.set("observation_start", start);
  if (end) url.searchParams.set("observation_end", end);
  return getJson("fred", url);
}

export function gdeltArticlesInWindow(query: string, maxRecords: number, startTime: string, endTime: string) {
  const start = Date.parse(startTime), end = Date.parse(endTime);
  if (!query.trim() || query.length > 250 || !Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 250 ||
      !Number.isFinite(start) || !Number.isFinite(end) || start >= end || end > Date.now()) {
    throw new Error("Invalid GDELT observation window.");
  }
  const format = (value: number) => new Date(value).toISOString().slice(0, 19).replace(/[-:T]/g, "");
  const url = new URL("https://api.gdeltproject.org/api/v2/doc/doc");
  url.searchParams.set("query", query.trim());
  url.searchParams.set("mode", "ArtList");
  url.searchParams.set("format", "json");
  url.searchParams.set("maxrecords", String(maxRecords));
  url.searchParams.set("sort", "DateDesc");
  url.searchParams.set("startdatetime", format(start));
  url.searchParams.set("enddatetime", format(end));
  return getJson<{ articles?: { seendate?: string; title?: string }[] }>("gdelt", url).then((result) => {
    const articles = (result.data.articles ?? []).filter((article) => {
      const stamp = article.seendate;
      if (typeof stamp !== "string" || !/^\d{8}T\d{6}Z$/.test(stamp)) return false;
      const parsed = Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`);
      return Number.isFinite(parsed) && parsed >= start && parsed <= end;
    });
    return { ...result, data: { ...result.data, articles } };
  });
}

export function gdeltArticles(query: string, maxRecords = 25, timespan = "24h") {
  if (!query.trim() || query.length > 250 || !Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 250 ||
      !/^(15min|[1-9]\d*(min|h|hours|d|days|w|weeks|m|months))$/.test(timespan) || timespan.length > 12) {
    throw new Error("Invalid GDELT query or timespan.");
  }
  const url = new URL("https://api.gdeltproject.org/api/v2/doc/doc");
  url.searchParams.set("query", query.trim());
  url.searchParams.set("mode", "ArtList");
  url.searchParams.set("format", "json");
  url.searchParams.set("maxrecords", String(maxRecords));
  url.searchParams.set("sort", "DateDesc");
  url.searchParams.set("timespan", timespan);
  return getJson("gdelt", url);
}
