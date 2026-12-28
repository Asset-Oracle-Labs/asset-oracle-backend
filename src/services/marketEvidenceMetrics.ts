import { CMC_COIN_METRICS, CMC_RWA_EXTRA_METRICS, CMC_RWA_METRICS } from "./coinmarketcapRwa.js";
import { CMC_MARKET_METRICS, CMC_MARKET_SOURCE } from "./coinmarketcapMarket.js";
import { RWAPIPE_METRICS } from "./rwaPipe.js";
import { ASSETCLAW_METRICS } from "./assetClaw.js";
import { ASSET_CHAIN_POOL_METRICS } from "./assetChainPool.js";
import { ASSET_CHAIN_NETWORK_METRICS, ASSET_CHAIN_NETWORK_SOURCE } from "./assetChainNetwork.js";
import { FOOTBALL_MATCH_METRICS, footballDataMetricValue } from "./footballDataMatches.js";
import { NBA_GAME_METRICS, nbaMetricValue } from "./nbaGames.js";
import { NFL_GAME_METRICS, nflMetricValue } from "./nflGames.js";
import { TENNIS_MATCH_METRICS, tennisMetricValue } from "./tennisMatches.js";
import { MMA_FIGHT_METRICS, mmaMetricValue } from "./mmaFights.js";
import { RUGBY_GAME_METRICS, rugbyMetricValue } from "./rugbyGames.js";
import {
  HIGHLIGHTLY_NCAAB_METRICS, HIGHLIGHTLY_NCAAB_SOURCE, HIGHLIGHTLY_NHL_METRICS, HIGHLIGHTLY_NHL_SOURCE,
  HIGHLIGHTLY_SOCCER_METRICS, HIGHLIGHTLY_SOCCER_SOURCE, highlightlyNcaabMetricValue, highlightlyNhlMetricValue,
  highlightlySoccerMetricValue,
} from "./highlightly.js";
import { CRICKET_MATCH_METRICS, cricketMetricValue } from "./cricketMatches.js";
import { F1_METRICS, f1MetricValue } from "./formulaOne.js";
import { imfMarketValue } from "./economicsData.js";

const FORBIDDEN_PATH_PARTS = new Set(["__proto__", "prototype", "constructor"]);

export function objectValue(value: unknown, path: string): unknown | null {
  if (!path || path.length > 160 || !/^[a-zA-Z0-9_$.-]+$/.test(path)) return null;
  let current: unknown = value;
  for (const part of path.split(".")) {
    if (FORBIDDEN_PATH_PARTS.has(part) || current === null || typeof current !== "object") return null;
    current = (current as Record<string, unknown>)[part];
  }
  return current === undefined ? null : current;
}

/** Conservative GDELT relevance check: every market term must appear in the article title. */
export function filterGdeltArticlesByRequiredTerms<T extends { title?: string }>(
  articles: T[],
  requiredTerms: string[],
): T[] {
  const terms = requiredTerms.map((term) => term.trim().toLocaleLowerCase("en"));
  if (terms.length < 2 || terms.some((term) => term.length < 2) || new Set(terms).size !== terms.length) {
    throw new Error("GDELT relevance screening requires at least two unique, non-empty market terms.");
  }
  return articles.filter((article) => {
    const title = typeof article.title === "string" ? article.title.toLocaleLowerCase("en") : "";
    return title.length > 0 && terms.every((term) => title.includes(term));
  });
}

/**
 * DeFiLlama metrics. "tvl" reads one protocol; "pool_apy" reads one yields pool (query.poolId); the others are prepared
 * by the RWA data provider.
 */
export const DEFILLAMA_METRICS = ["tvl", "price", "rwa_total_tvl", "change_1d", "change_7d", "pool_apy"] as const;

/** Provider metric contract shared by proposal validation and evidence extraction. */
export function isSupportedMetric(provider: string, metric: string): boolean {
  const fixed: Record<string, string[]> = {
    coingecko: ["price_usd", "BTC/USD"],
    // Asset Chain tokens: transfers in the 24 hours before the observation time, and total supply.
    // Asset Chain: transfers and supply from the token; market cap, price and volume in USD from its Uniswap V3 pool.
    assetchain: ["transfers_24h", "total_supply", ...ASSET_CHAIN_POOL_METRICS],
    defillama: [...DEFILLAMA_METRICS],
    // Asset Chain network (25 Dec 2026): one UTC day's transactions (explorer), DEX volume or
    // value locked (DefiLlama).
    [ASSET_CHAIN_NETWORK_SOURCE]: [...ASSET_CHAIN_NETWORK_METRICS],
    gdelt: ["articles.length"],
    fred: ["observations.0.value"],
    // Validator-decided official announcements (release calendar): YES or NO, from the publisher's own release.
    "official-release": ["market-outcome"],
    // ExchangeRate-API: the rate for one base/quote pair, prepared by the exchange-rate provider.
    exchangerate: ["rate"],
    // BLS: the figure for the market's month (inflation, unemployment, jobs, producer prices), prepared by the BLS provider.
    bls: ["value"],
    // football-data.org: the result of one finished match, worked out from its regular-time score.
    "football-data": [...FOOTBALL_MATCH_METRICS],
    // API-Sports NBA: the result of one finished game, from its final score (overtime included).
    "api-nba": [...NBA_GAME_METRICS],
    // API-Sports American Football (NFL): the result of one finished game, overtime included.
    "api-american-football": [...NFL_GAME_METRICS],
    // Live Tennis API: one completed singles match (winner, total games, deciding set).
    livetennisapi: [...TENNIS_MATCH_METRICS],
    // Sports added 16 Dec 2026: UFC fights and rugby games (API-Sports), T20 cricket (CricketData.org), Formula 1 (Jolpica).
    "api-mma": [...MMA_FIGHT_METRICS],
    "api-rugby": [...RUGBY_GAME_METRICS],
    // Highlightly (22 Dec 2026): extra soccer competitions (regular-time result) and NHL games (final score).
    [HIGHLIGHTLY_SOCCER_SOURCE]: [...HIGHLIGHTLY_SOCCER_METRICS],
    [HIGHLIGHTLY_NHL_SOURCE]: [...HIGHLIGHTLY_NHL_METRICS],
    [HIGHLIGHTLY_NCAAB_SOURCE]: [...HIGHLIGHTLY_NCAAB_METRICS],
    cricketdata: [...CRICKET_MATCH_METRICS],
    "jolpica-f1": [...F1_METRICS],
    // CoinMarketCap RWA: one tokenized asset's latest quote, prepared by the CoinMarketCap RWA provider.
    "coinmarketcap-rwa": [...CMC_RWA_METRICS, ...CMC_COIN_METRICS, ...CMC_RWA_EXTRA_METRICS],
    // Crypto market figures from CoinMarketCap (owner, 28 Dec 2026).
    [CMC_MARKET_SOURCE]: [...CMC_MARKET_METRICS],
    // RWA Pipe: one treasury fund across its chains (24-hour value change, total value, yield).
    rwapipe: [...RWAPIPE_METRICS],
    // AssetClaw Markets (partner): Asset Chain tokens (24-hour median price change, live price, volume, liquidity, holders).
    assetclaw: [...ASSETCLAW_METRICS],
    "world-bank": ["1.0.value"],
    // IMF World Economic Outlook: one country's figure for query.year, rounded to one decimal.
    imf: ["year_value"],
    "api-football": ["response.length"],
    sportmonks: ["data.length"],
    "open-meteo": [
      "daily.temperature_2m_max", "daily.temperature_2m_min",
      "daily.precipitation_sum", "daily.weather_code",
      // One-day weather markets read the single day's value.
      "daily.precipitation_sum.0", "daily.temperature_2m_max.0", "daily.temperature_2m_min.0",
      // Milestone 3: a day's mean PM2.5, highest waves and river flow.
      "daily.pm2_5_mean.0", "daily.wave_height_max.0", "daily.river_discharge.0",
    ],
    // Earthquakes (USGS) and satellite fire detections (NASA FIRMS) in a period; Wikipedia views in a period.
    usgs: ["count"],
    "nasa-firms": ["count"],
    wikipedia: ["views", "views_lead"],
    // AfriFlux: one product's money in (US dollars) or depositing wallets on one complete UTC day.
    afriflux: ["inflow_usd", "wallets", "inflow_lead"],
    // RWA > African stocks (27 Dec 2026): an NGX index close or the All-Share's week move (NGN Market), and another
    // African exchange's index level or share price (Mansa).
    ngnmarket: ["close", "week_abs_change_pct"],
    mansa: ["value"],
  };
  if (fixed[provider]?.includes(metric)) return true;
  if (provider === "coingecko") return /^market_data\.(?:current_price|average_price_24h|market_cap|total_volume|circulating_supply)\.[a-z0-9-]{2,12}$/i.test(metric);
  // DexScreener markets read the deepest eligible pool for a token, prepared by the RWA data provider.
  if (provider === "dexscreener") return /^(priceUsd|liquidity\.usd|volume\.h24|txns\.h24|priceChange\.h24)$/.test(metric);
  return false;
}

/**
 * Extract a scalar metric from the provider's documented response shape.
 * Aliases are retained for existing approved markets while new proposals use
 * the explicit provider response path.
 */
export function extractMetricValue(provider: string, data: unknown, metric: string, query: Record<string, unknown> = {}): unknown | null {
  if (provider === "coingecko" && metric === "BTC/USD") {
    return objectValue(data, "market_data.current_price.usd");
  }
  if (provider === "coingecko" && metric === "price_usd") {
    return objectValue(data, "market_data.current_price.usd");
  }
  if (provider === "defillama" && metric === "tvl") {
    // /tvl/{protocol} returns a bare number; the protocol list returns an object with a tvl field.
    if (typeof data === "number") return Number.isFinite(data) ? data : null;
    return objectValue(data, "tvl");
  }
  if (provider === "gdelt" && metric === "articles.length") {
    const relevantArticles = objectValue(data, "relevant_articles");
    return Array.isArray(relevantArticles) ? relevantArticles.length : null;
  }
  if (provider === "imf" && metric === "year_value") {
    return imfMarketValue(data, String(query.indicator ?? ""), String(query.country ?? ""), Number(query.year));
  }
  // CoinMarketCap crypto market readings carry the market's value ready-made.
  if (provider === CMC_MARKET_SOURCE) {
    const value = objectValue(data, "value");
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  // NGN Market and Mansa readings carry the market's value ready-made.
  if ((provider === "ngnmarket" && (metric === "close" || metric === "week_abs_change_pct")) || (provider === "mansa" && metric === "value")) {
    const value = objectValue(data, "value");
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  if (provider === "football-data") return footballDataMetricValue(data, metric);
  if (provider === "api-nba") return nbaMetricValue(data, metric);
  if (provider === "api-american-football") return nflMetricValue(data, metric);
  if (provider === "livetennisapi") return tennisMetricValue(data, metric);
  if (provider === "api-mma") return mmaMetricValue(data, metric);
  if (provider === "api-rugby") return rugbyMetricValue(data, metric);
  if (provider === HIGHLIGHTLY_SOCCER_SOURCE) return highlightlySoccerMetricValue(data, metric);
  if (provider === HIGHLIGHTLY_NHL_SOURCE) return highlightlyNhlMetricValue(data, metric);
  if (provider === HIGHLIGHTLY_NCAAB_SOURCE) return highlightlyNcaabMetricValue(data, metric);
  if (provider === "cricketdata") return cricketMetricValue(data, metric);
  if (provider === "jolpica-f1") return f1MetricValue(data, metric, query);
  if (provider === "api-football" && metric === "response.length") {
    const response = objectValue(data, "response");
    return Array.isArray(response) ? response.length : null;
  }
  if (provider === "sportmonks" && metric === "data.length") {
    const fixtures = objectValue(data, "data");
    return Array.isArray(fixtures) ? fixtures.length : null;
  }
  return objectValue(data, metric);
}
