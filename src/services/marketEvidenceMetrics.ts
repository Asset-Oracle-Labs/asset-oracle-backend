import { CMC_COIN_METRICS, CMC_RWA_METRICS } from "./coinmarketcapRwa.js";
import { RWAPIPE_METRICS } from "./rwaPipe.js";
import { ASSET_CHAIN_POOL_METRICS } from "./assetChainPool.js";
import { FOOTBALL_MATCH_METRICS, footballDataMetricValue } from "./footballDataMatches.js";
import { NBA_GAME_METRICS, nbaMetricValue } from "./nbaGames.js";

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

/** DeFiLlama metrics. "tvl" reads one protocol; the others are prepared by the RWA data provider. */
export const DEFILLAMA_METRICS = ["tvl", "price", "rwa_total_tvl", "change_1d", "change_7d"] as const;

/** Provider metric contract shared by proposal validation and evidence extraction. */
export function isSupportedMetric(provider: string, metric: string): boolean {
  const fixed: Record<string, string[]> = {
    coingecko: ["price_usd", "BTC/USD"],
    // Asset Chain tokens: transfers in the 24 hours before the observation time, and total supply.
    // Asset Chain: transfers and supply from the token; market cap, price and volume in USD from its Uniswap V3 pool.
    assetchain: ["transfers_24h", "total_supply", ...ASSET_CHAIN_POOL_METRICS],
    defillama: [...DEFILLAMA_METRICS],
    gdelt: ["articles.length"],
    fred: ["observations.0.value"],
    // ExchangeRate-API: the rate for one base/quote pair, prepared by the exchange-rate provider.
    exchangerate: ["rate"],
    // BLS: the figure for the market's month (inflation, unemployment, jobs, producer prices), prepared by the BLS provider.
    bls: ["value"],
    // football-data.org: the result of one finished match, worked out from its regular-time score.
    "football-data": [...FOOTBALL_MATCH_METRICS],
    // API-Sports NBA: the result of one finished game, from its final score (overtime included).
    "api-nba": [...NBA_GAME_METRICS],\n    // API-Sports American Football game outcomes.\n    "api-nfl": ["home_win", "total_points", "home_points", "away_points"],
    // CoinMarketCap RWA: one tokenized asset's latest quote, prepared by the CoinMarketCap RWA provider.
    "coinmarketcap-rwa": [...CMC_RWA_METRICS, ...CMC_COIN_METRICS],
    // RWA Pipe: one treasury fund across its chains (24-hour value change, total value, yield).
    rwapipe: [...RWAPIPE_METRICS],
    "world-bank": ["1.0.value"],
    "api-football": ["response.length"],
    sportmonks: ["data.length"],
    "open-meteo": [
      "daily.temperature_2m_max", "daily.temperature_2m_min",
      "daily.precipitation_sum", "daily.weather_code",
    ],
  };
  if (fixed[provider]?.includes(metric)) return true;
  if (provider === "coingecko") return /^market_data\.(?:current_price|market_cap|total_volume)\.[a-z0-9-]{2,12}$/i.test(metric);
  // DexScreener markets read the deepest eligible pool for a token, prepared by the RWA data provider.
  if (provider === "dexscreener") return /^(priceUsd|liquidity\.usd|volume\.h24|txns\.h24|priceChange\.h24)$/.test(metric);
  return false;
}

/**
 * Extract a scalar metric from the provider's documented response shape.
 * Aliases are retained for existing approved markets while new proposals use
 * the explicit provider response path.
 */
export function extractMetricValue(provider: string, data: unknown, metric: string): unknown | null {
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
  if (provider === "football-data") return footballDataMetricValue(data, metric);
  if (provider === "api-nba") return nbaMetricValue(data, metric);\n  if (provider === "api-nfl") {\n    const response = objectValue(data, "response");\n    if (!Array.isArray(response) || response.length !== 1) return null;\n    const game = response[0] as Record<string, unknown>;\n    const scores = game.scores as Record<string, unknown> | undefined;\n    const home = scores?.home as Record<string, unknown> | undefined;\n    const away = scores?.away as Record<string, unknown> | undefined;\n    const hs = Number(home?.total), as = Number(away?.total);\n    if (!Number.isFinite(hs) || !Number.isFinite(as)) return null;\n    if (metric === "home_points") return hs;\n    if (metric === "away_points") return as;\n    if (metric === "total_points") return hs + as;\n    if (metric === "home_win") {\n      const status = objectValue(game, "game.status.short");\n      if (!["FT", "AOT"].includes(String(status))) return null;\n      return hs > as ? 1 : 0;\n    }\n  }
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
