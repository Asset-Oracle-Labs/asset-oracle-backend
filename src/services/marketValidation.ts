import { z } from "zod";
import { isSupportedMetric } from "./marketEvidenceMetrics.js";
import { safeCrestUrl } from "./footballDataMatches.js";
import { safeNbaLogoUrl } from "./nbaGames.js";
import { safeUploadedImage } from "./uploadedImage.js";
import { selectProvidersForMarket } from "./marketProviderRouter.js";

/** A team logo is either a link from a trusted host or a small picture uploaded with the proposal. */
const isAcceptedLogo = (value: string) =>
  safeCrestUrl(value) !== null || safeNbaLogoUrl(value) !== null || safeUploadedImage(value) !== null;

const resolutionRuleSchema = z.object({
  sourceId: z.string().trim().min(1, "A data source is required"),
  metric: z.string().trim().min(1, "A metric is required"),
  comparison: z.enum(["ABOVE", "AT_LEAST", "BELOW", "EQUALS"]),
  targetValue: z.number().finite(),
  currency: z.string().trim().optional(),
  observationTime: z.string().datetime({
    offset: true,
    message: "Use a valid ISO 8601 observation time with timezone",
  }),
  description: z.string().trim().min(10, "Explain the resolution rule"),
  // Generated "up or down since it opened" markets: an unchanged value is refunded (validators vote INVALID).
  refundIfUnchanged: z.boolean().optional(),
  query: z.object({
    coinId: z.string().trim().min(1).max(100).optional(),
    vsCurrency: z.string().trim().min(2).max(12).optional(),
    page: z.number().int().min(1).max(1000).optional(),
    perPage: z.number().int().min(1).max(250).optional(),
    search: z.string().trim().min(1).max(250).optional(),
    timespan: z.string().regex(/^(15min|[1-9]\d*(min|h|hours|d|days|w|weeks|m|months))$/).max(12).optional(),
    maxRecords: z.number().int().min(1).max(250).optional(),
    requiredTerms: z.array(z.string().trim().min(2).max(60)).min(2).max(10).optional(),
    chain: z.string().trim().min(1).max(40).optional(),
    tokenAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
    // Asset Chain token markets: the symbol the contract must report, so a wrong address is refused.
    tokenSymbol: z.string().trim().min(1).max(20).optional(),
    protocol: z.string().trim().min(1).max(100).optional(),
    // Validator-decided markets: the official page validators read the result from (linked in their vote message).
    officialUrl: z.string().trim().url().max(300).refine((value) => value.startsWith("https://"), "Use an https address").optional(),
    // RWA > Wealth: whose net worth, and the line (billions of US dollars) the Support admin set for the week.
    person: z.string().regex(/^[a-z][a-z-]{1,40}$/).optional(),
    lineBillions: z.number().positive().max(10_000).optional(),
    // DeFiLlama yields pool (one savings or staking rate), a UUID.
    poolId: z.string().trim().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).optional(),
    date: z.string().date().optional(),
    league: z.number().int().positive().optional(),
    season: z.number().int().min(1900).max(2200).optional(),
    seriesId: z.string().trim().min(1).max(80).optional(),
    start: z.string().date().optional(),
    end: z.string().date().optional(),
    units: z.enum(["lin", "chg", "ch1", "pch", "pc1", "pca", "cch", "cca", "log"]).optional(),
    country: z.string().trim().min(2).max(3).optional(),
    indicator: z.string().trim().min(1).max(80).optional(),
    dateRange: z.string().regex(/^\d{4}:\d{4}$/).optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    startDate: z.string().date().optional(),
    endDate: z.string().date().optional(),
    // Currency pair for ExchangeRate-API markets, such as USD and NGN.
    base: z.string().regex(/^[A-Z]{3}$/).optional(),
    quote: z.string().regex(/^[A-Z]{3}$/).optional(),
    // football-data.org and NBA game markets: the match, the two teams and their crests (kept so cards can show them).
    matchId: z.number().int().positive().optional(),
    homeTeam: z.string().trim().min(1).max(80).optional(),
    awayTeam: z.string().trim().min(1).max(80).optional(),
    homeCrest: z.string().max(30_000).refine(isAcceptedLogo, "Team images must be a small PNG, JPEG or WebP picture, or a link from a trusted host.").optional(),
    awayCrest: z.string().max(30_000).refine(isAcceptedLogo, "Team images must be a small PNG, JPEG or WebP picture, or a link from a trusted host.").optional(),
    // The picture a person attached to a non-sports proposal. Shown on the card, never used to resolve the market.
    image: z.string().max(30_000).refine((value) => safeUploadedImage(value) !== null, "The image must be a small PNG, JPEG or WebP picture.").optional(),
    competition: z.string().trim().min(1).max(80).optional(),
    // Cricket (CricketData.org): the provider's own match ID (a UUID); matchId is a number made from it.
    externalId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).optional(),
    // Formula 1 (Jolpica): the race (season and round) and the driver or constructors the market is about.
    round: z.number().int().min(1).max(40).optional(),
    driverId: z.string().regex(/^[a-z0-9_]{1,60}$/).optional(),
    constructorId: z.string().regex(/^[a-z0-9_]{1,60}$/).optional(),
    versusConstructorId: z.string().regex(/^[a-z0-9_]{1,60}$/).optional(),
    // CoinMarketCap RWA markets: the asset's CoinMarketCap RWA slug, such as "tesla".
    rwaSlug: z.string().regex(/^[a-z0-9-]{1,100}$/).optional(),
    // CoinMarketCap (owner, 28 Dec 2026): the other asset or coin of a head-to-head market, a category's exact name,
    // and whether a crypto market is a day or a week (Crypto > 24 hours or 7 days).
    versusRwaSlug: z.string().regex(/^[a-z0-9-]{1,100}$/).optional(),
    versusCmcSlug: z.string().regex(/^[a-z0-9-]{1,100}$/).optional(),
    cmcCategory: z.string().trim().min(2).max(80).regex(/^[A-Za-z0-9 ()&.,'-]+$/).optional(),
    span: z.enum(["day", "week"]).optional(),
    // Asset Chain pool markets: the Uniswap V3 pool the token trades in, and the CoinGecko id of the pool's other token
    // (its USD price turns the pool price into dollars).
    // BLS release markets: the measure taken from the series, and the month the release reports on.
    blsMeasure: z.enum(["yoy_percent", "level", "monthly_change", "mom_percent"]).optional(),
    periodYear: z.number().int().min(2000).max(2100).optional(),
    periodMonth: z.number().int().min(1).max(12).optional(),
    // IMF outlook markets: the year whose figure the outlook gives (for this year, a projection).
    year: z.number().int().min(2000).max(2100).optional(),
    poolAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
    quoteCoinId: z.string().regex(/^[a-z0-9-]{1,100}$/).optional(),
    // CoinMarketCap coin slug (treasury funds listed as coins, such as "hashnote-usyc"); also used for their logos.
    cmcSlug: z.string().regex(/^[a-z0-9-]{1,100}$/).optional(),
    // RWA Pipe markets: the fund symbol, such as "BUIDL", read across all of its chains.
    fundSymbol: z.string().regex(/^[A-Z0-9]{2,12}$/).optional(),
    // Milestone 3 Regional: the Open-Meteo kind and place name; USGS magnitude and optional region box (with its
    // name); Wikipedia page (and, for head-to-head markets, the page it is compared with). NASA FIRMS uses country.
    kind: z.enum(["temperature_max", "precipitation", "pm2_5", "wave_height", "river_discharge"]).optional(),
    city: z.string().trim().min(2).max(60).optional(),
    region: z.string().trim().min(2).max(60).optional(),
    minMagnitude: z.number().min(2).max(9.5).optional(),
    minLatitude: z.number().min(-90).max(90).optional(),
    maxLatitude: z.number().min(-90).max(90).optional(),
    minLongitude: z.number().min(-180).max(180).optional(),
    maxLongitude: z.number().min(-180).max(180).optional(),
    article: z.string().trim().min(1).max(120).optional(),
    // AfriFlux: the product's name as AfriFlux lists it (its slug is looked up, never hard-coded).
    venue: z.string().trim().min(2).max(60).optional(),
    // AfriFlux head-to-head: the other app, as AfriFlux lists it.
    versusVenue: z.string().trim().min(2).max(60).optional(),
    versusArticle: z.string().trim().min(1).max(120).optional(),
    // Culture (owner, 28 Dec 2026): which Culture tab on the site shows the market. Display only; never used to resolve.
    cultureTab: z.enum(["music", "awards", "screen", "reality", "football"]).optional(),
    // RWA > African stocks (27 Dec 2026). NGN Market: the NGX index, "ASI" for the All-Share Index or an index symbol
    // such as NGXOILGAS. Mansa: the exchange (JSE, NSE, GSE, EGX, BRVM) and either an index name or a share's ticker.
    stockIndex: z.string().regex(/^[A-Z0-9]{2,20}$/).optional(),
    exchangeCode: z.string().regex(/^[A-Z]{2,6}$/).optional(),
    indexName: z.string().trim().min(2).max(60).optional(),
    ticker: z.string().regex(/^[A-Z0-9.]{1,15}$/).optional(),
    // Multi-outcome and range markets: several YES/NO markets shown together as one question. groupKey ties them
    // together (e.g. "range:BTC:2026-12-14"), groupTitle is the shared question. Display only; never used to resolve.
    groupKey: z.string().regex(/^[A-Za-z0-9:_.-]{1,80}$/).optional(),
    groupTitle: z.string().trim().min(3).max(140).optional(),
    // What the market's data looked like when it was generated: shown on the card, never used to resolve the market.
    snapshot: z.object({
      value: z.number().finite(),
      at: z.string().datetime({ offset: true }),
      change24h: z.number().finite().optional(),
      trend: z.array(z.number().finite()).min(2).max(48).optional(),
    }).optional(),
    // AssetClaw Genesis markets: what the blue card shows at listing. Display only; never used to resolve the market.
    // Without this field the schema dropped the snapshot, so the first Genesis markets (15 Dec 2026) had none.
    genesisCard: z.object({
      kind: z.enum(["mints", "pulse", "whales"]),
      at: z.string().datetime({ offset: true }),
      minted: z.number().int().min(0).nullable().optional(),
      supply: z.number().int().positive().optional(),
      lastMintAt: z.string().datetime({ offset: true }).nullable().optional(),
      score: z.number().finite().min(0).max(100).optional(),
      label: z.string().trim().max(40).nullable().optional(),
      lastUsd: z.number().finite().min(0).nullable().optional(),
      lastSide: z.string().trim().max(12).nullable().optional(),
      lastSymbol: z.string().trim().max(20).nullable().optional(),
      lastAt: z.string().datetime({ offset: true }).nullable().optional(),
      count7d: z.number().int().min(0).optional(),
    }).optional(),
  }).optional(),
});

/** Source of markets settled only by validator votes (no data provider reads them). */
export const HUMAN_VALIDATION_SOURCE = "human-validation";
export const HUMAN_VALIDATION_METRIC = "market-outcome";

const marketProposalShape = z.object({
  question: z.string().trim().min(15, "The question must contain at least 15 characters").max(240, "The question cannot exceed 240 characters"),
  description: z.string().trim().min(20, "Provide at least 20 characters of description").max(2000, "The description cannot exceed 2000 characters"),
  category: z.enum(["Digital Assets", "Sports", "Economics", "RWA", "Regional"]),
  sport: z.enum(["football", "basketball", "tennis", "american-football", "cricket", "mma", "rugby", "formula-1", "hockey"]).optional(),
  closesAt: z.string().datetime({ offset: true, message: "Use a valid ISO 8601 closing date with timezone" }),
  resolvesAt: z.string().datetime({ offset: true, message: "Use a valid ISO 8601 resolution date with timezone" }),
  resolutionRule: resolutionRuleSchema,
});

type MarketProposalShape = z.infer<typeof marketProposalShape>;

function refineMarket(market: MarketProposalShape, context: z.RefinementCtx, options: { allowHumanValidation: boolean }) {
  if (market.category === "Sports" && !market.sport) {
    context.addIssue({ code: "custom", path: ["sport"], message: "Choose football, basketball, tennis, American football (NFL), cricket, MMA, rugby or Formula 1 for a sports market." });
  }
  if (market.category !== "Sports" && market.sport) {
    context.addIssue({ code: "custom", path: ["sport"], message: "Sport can only be set for Sports markets." });
  }
  const sourceId = market.resolutionRule.sourceId.trim().toLowerCase();
  // Validator-voted markets (Regional creators): no provider, so only the metric and the dates are checked.
  if (options.allowHumanValidation && sourceId === HUMAN_VALIDATION_SOURCE) {
    if (market.resolutionRule.metric.trim() !== HUMAN_VALIDATION_METRIC) {
      context.addIssue({ code: "custom", path: ["resolutionRule", "metric"], message: `Validator-voted markets use the "${HUMAN_VALIDATION_METRIC}" metric.` });
    }
    checkDates(market, context);
    return;
  }
  try {
    selectProvidersForMarket({ category: market.category, sourceId });
  } catch {
    context.addIssue({
      code: "custom",
      path: ["resolutionRule", "sourceId"],
      message: `Provider "${sourceId}" is not currently enabled for the ${market.category} market category.`,
    });
  }
  if (!isSupportedMetric(sourceId, market.resolutionRule.metric.trim())) {
    context.addIssue({ code: "custom", path: ["resolutionRule", "metric"], message: "Choose a metric supported by the configured provider." });
  }
  const query = market.resolutionRule.query;
  const requiredQueryFields: Record<string, string[]> = {
    coingecko: ["coinId"],
    // DexScreener markets read the deepest eligible pool for one token.
    dexscreener: ["chain", "tokenAddress"],
    // DeFiLlama needs different fields depending on the metric.
    defillama: (() => {
      const metric = market.resolutionRule.metric.trim();
      if (metric === "price") return ["chain", "tokenAddress"];
      if (metric === "rwa_total_tvl") return [];
      if (metric === "pool_apy") return ["poolId"];
      return ["protocol"];
    })(),
    sportmonks: ["date"],
    "api-football": ["date"], fred: ["seriesId"], "world-bank": ["country", "indicator"],
    imf: ["country", "indicator", "year"],
    exchangerate: ["base", "quote"],
    bls: ["seriesId", "blsMeasure", "periodYear", "periodMonth"],
    "football-data": ["matchId"],
    "api-nba": ["matchId"],
    "api-american-football": ["matchId"],
    livetennisapi: ["matchId"],
    "api-mma": ["matchId"],
    "api-rugby": ["matchId"],
    "highlightly-soccer": ["matchId"],
    "highlightly-nhl": ["matchId"],
    "highlightly-ncaab": ["matchId"],
    cricketdata: ["matchId", "externalId"],
    "jolpica-f1": market.resolutionRule.metric.trim() === "constructor_ahead" ? ["season", "round", "constructorId", "versusConstructorId"] : ["season", "round", "driverId"],
    // Tokenized stocks use the RWA slug; treasury funds listed as coins use the coin slug.
    "coinmarketcap-rwa": market.resolutionRule.metric.trim() === "market_cap" ? ["cmcSlug"]
      : market.resolutionRule.metric.trim() === "category_market_cap" ? ["cmcCategory"]
        : market.resolutionRule.metric.trim() === "tokenized_market_cap_lead" ? ["rwaSlug", "versusRwaSlug"] : ["rwaSlug"],
    coinmarketcap: market.resolutionRule.metric.trim() === "percent_change_7d_lead" ? ["span", "cmcSlug", "versusCmcSlug"]
      : market.resolutionRule.metric.trim() === "cmc_rank" ? ["span", "cmcSlug"] : ["span"],
    rwapipe: ["fundSymbol"],
    // Pool metrics (median price, volume, trades) read the pinned pool's candles; the rest need only the token.
    assetclaw: ["median_price_change_24h_pct", "volume_change_24h_pct", "trades_change_24h_pct"].includes(market.resolutionRule.metric.trim()) ? ["tokenAddress", "poolAddress"] : ["tokenAddress"],
    assetchain: ["market_cap_usd", "volume_24h_usd", "price_usd"].includes(market.resolutionRule.metric.trim())
      ? ["chain", "tokenAddress", "poolAddress", "quoteCoinId"]
      : ["chain", "tokenAddress"],
    gdelt: ["search", "timespan"], "open-meteo": ["latitude", "longitude", "startDate", "endDate"],
    usgs: ["startDate", "endDate", "minMagnitude"],
    "nasa-firms": ["country", "startDate", "endDate"],
    wikipedia: ["article", "startDate", "endDate"],
    "assetchain-network": ["startDate", "endDate"],
    afriflux: ["venue", "startDate"],
    ngnmarket: ["stockIndex"],
    mansa: market.resolutionRule.query?.ticker !== undefined ? ["exchangeCode", "ticker"] : ["exchangeCode", "indexName"],
  };
  const missing = (requiredQueryFields[sourceId] ?? []).filter((field) => !query || query[field as keyof typeof query] === undefined);
  if (sourceId === "gdelt" && (!query?.requiredTerms || query.requiredTerms.length < 2)) {
    context.addIssue({ code: "custom", path: ["resolutionRule", "query", "requiredTerms"], message: "GDELT markets require at least two market-specific requiredTerms so raw search hits cannot be counted as relevant evidence." });
  }
  if (missing.length) context.addIssue({ code: "custom", path: ["resolutionRule", "query"], message: `Provider query requires: ${missing.join(", ")}.` });
  if (query?.start && query?.end && query.start > query.end) {
    context.addIssue({ code: "custom", path: ["resolutionRule", "query"], message: "Query start date must not be after end date." });
  }
  if (query?.startDate && query?.endDate && query.startDate > query.endDate) {
    context.addIssue({ code: "custom", path: ["resolutionRule", "query"], message: "Query start date must not be after end date." });
  }
  checkDates(market, context);
}

function checkDates(market: MarketProposalShape, context: z.RefinementCtx) {
  if (Date.parse(market.closesAt) <= Date.now()) {
    context.addIssue({ code: "custom", path: ["closesAt"], message: "The closing date must be in the future" });
  }
  if (Date.parse(market.resolvesAt) <= Date.parse(market.closesAt)) {
    context.addIssue({ code: "custom", path: ["resolvesAt"], message: "The resolution time must be after the closing time" });
  }
}

export const marketProposalSchema = marketProposalShape.superRefine((market, context) =>
  refineMarket(market, context, { allowHumanValidation: false }));

/**
 * Manually submitted proposals are settled by validators from the proposal's stated resolution criteria.
 * Provider-backed/automated proposals continue to use marketProposalSchema and must name an enabled provider.
 */
export const manualMarketProposalSchema = marketProposalShape.superRefine((market, context) =>
  refineMarket(market, context, { allowHumanValidation: true }));

/** Backwards-compatible name used by the Regional creator workflow. */
export const regionalCreatorProposalSchema = manualMarketProposalSchema;

export type MarketProposalInput = z.infer<typeof marketProposalSchema>;
export type ManualMarketProposalInput = z.infer<typeof manualMarketProposalSchema>;
