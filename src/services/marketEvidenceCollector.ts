import { createHash } from "node:crypto";
import { getMarketProposal } from "./marketStore.js";
import { extractMetricValue, filterGdeltArticlesByRequiredTerms } from "./marketEvidenceMetrics.js";
import { selectProvidersForMarket } from "./marketProviderRouter.js";
import { saveMarketEvidence, type MarketEvidenceInput, type StoredMarketEvidence } from "./marketEvidenceStore.js";
import type { MarketProposalInput } from "./marketValidation.js";
import {
  apiFootballFixtures, coingeckoHistoricalPrice, dexscreenerSearch,
  defiLlamaProtocolTvl, fredObservations, imfDataMapper, openMeteoHistorical,
  sportmonksFixturesByDate, worldBankIndicator, gdeltArticlesInWindow,
} from "./dataProviders.js";
import { HIGHLIGHTLY_NCAAB_SOURCE, HIGHLIGHTLY_NHL_SOURCE, HIGHLIGHTLY_SOCCER_SOURCE, ncaabGame, nhlGame, soccerMatch } from "./highlightly.js";
import { defiLlamaCoinPriceAt, defiLlamaCoingeckoPriceAt, defiLlamaPoolApy, defiLlamaRwaOverview, dexscreenerBestPair } from "./rwaDataProviders.js";
import { ASSET_CHAIN_NETWORK_SOURCE, assetChainNetworkEvidence } from "./assetChainNetwork.js";
import { isPointUsdPrice, pricesAgree, type Comparison } from "./priceSecondSource.js";
import { exchangeRateLatest, frankfurterCovers, frankfurterRate, ratesAgree } from "./exchangeRateProvider.js";
import { afrifluxDayEvidence, afrifluxPeriodEvidence } from "./afrifluxProvider.js";
import { ngnMarketEvidence } from "./ngnMarketProvider.js";
import { mansaEvidence } from "./mansaProvider.js";
import { firmsCount, openMeteoDayEvidence, usgsCount, wikipediaViews, type OpenMeteoKind } from "./regionalProviders.js";
import { footballDataMatch } from "./footballDataProvider.js";
import { nbaGame } from "./nbaProvider.js";
import { nflGame } from "./nflProvider.js";
import { tennisMatch } from "./tennisProvider.js";
import { mmaFight } from "./mmaFights.js";
import { rugbyGame } from "./rugbyGames.js";
import { cricketMatchInfo } from "./cricketMatches.js";
import { f1RaceResults } from "./formulaOne.js";
import { assetChainTokenEvidence } from "./assetChainTokens.js";
import { cmcCategoryEvidence, cmcCoinQuoteEvidence, cmcRwaLeadEvidence, cmcRwaQuoteEvidence } from "./coinmarketcapRwa.js";
import { CMC_MARKET_SOURCE, cmcMarketEvidence } from "./coinmarketcapMarket.js";
import { rwaPipeFundEvidence } from "./rwaPipe.js";
import { rwaPipeStoredEvidence } from "./rwaPipeStored.js";
import { assetClawEvidence } from "./assetClaw.js";
import { ASSET_CHAIN_POOL_METRICS, assetChainPoolEvidence } from "./assetChainPool.js";
import { blsEvidence, type BlsMeasure } from "./blsData.js";

type QueryParams = {
  vsCurrency?: string; page?: number; perPage?: number; search?: string; timespan?: string; maxRecords?: number;
  chain?: string; tokenAddress?: string; tokenSymbol?: string; protocol?: string;
  date?: string; league?: number; season?: number;
  seriesId?: string; start?: string; end?: string; units?: string;
  country?: string; indicator?: string; dateRange?: string; requiredTerms?: string[];
  latitude?: number; longitude?: number; startDate?: string; endDate?: string;
  base?: string; quote?: string; matchId?: number; rwaSlug?: string; cmcSlug?: string; fundSymbol?: string;
  poolAddress?: string; quoteCoinId?: string;
  blsMeasure?: string; periodYear?: number; periodMonth?: number;
};

/** DeFiLlama refreshes TVL about hourly; a latest-only reading must be taken within this time of the observation. */
export const DEFILLAMA_LATEST_MAX_DELAY_MS = 90 * 60_000;

/** What one provider reading produced for a resolution rule, before it is stored anywhere. */
export type RuleEvidence = Omit<MarketEvidenceInput, "proposalId" | "verificationStatus">;

function regionBboxOf(query: Record<string, unknown>) {
  const keys = ["minLatitude", "maxLatitude", "minLongitude", "maxLongitude"] as const;
  return keys.every((key) => typeof query[key] === "number")
    ? { minLatitude: query.minLatitude as number, maxLatitude: query.maxLatitude as number, minLongitude: query.minLongitude as number, maxLongitude: query.maxLongitude as number }
    : undefined;
}

export async function collectMarketEvidence(proposalId: string): Promise<{
  evidence: StoredMarketEvidence;
  inserted: boolean;
}> {
  const proposal = await getMarketProposal(proposalId);
  if (!proposal) throw new Error("Market proposal not found.");
  if (proposal.status !== "APPROVED") throw new Error("Evidence can only be collected for an approved market proposal.");
  const reading = await fetchRuleEvidence({ category: proposal.category, rule: proposal.resolutionRule });
  return saveMarketEvidence({ proposalId: proposal.id, ...reading, verificationStatus: "UNREVIEWED" });
}

/**
 * Reads the provider named in a resolution rule at its observation time and returns the evidence, without storing it.
 * Markets store it as market evidence; Asset Oracle Verify stores it on the partner's request. Both get the same
 * provider rules (allowed provider for the category, freshness checks, "no result yet" refusals).
 */
export async function fetchRuleEvidence(input: {
  category: MarketProposalInput["category"];
  rule: MarketProposalInput["resolutionRule"];
}): Promise<RuleEvidence> {
  const rule = input.rule as MarketProposalInput["resolutionRule"] & { query?: QueryParams };
  const provider = rule.sourceId.trim().toLowerCase();
  const [selected] = selectProvidersForMarket({ category: input.category, sourceId: provider });
  const query = rule.query ?? {};
  const observationTime = Date.parse(rule.observationTime);
  if (!Number.isFinite(observationTime) || observationTime > Date.now()) {
    throw new Error("The configured market observation time is invalid or in the future; no recommendation can be prepared.");
  }
  let result;

  switch (selected) {
    case "coingecko":
      if (!query.coinId) throw new Error("CoinGecko evidence requires query.coinId.");
      // Average-price markets need the whole 24 hours before the observation time, not just the last hour.
      result = await coingeckoHistoricalPrice(query.coinId, query.vsCurrency ?? "usd", rule.observationTime, {
        averageWindowMs: /\.average_price_24h\./i.test(rule.metric) ? 24 * 60 * 60_000 : undefined,
      });
      break;
    case "dexscreener":
      // RWA markets read the deepest pool for the token; thin pools are refused.
      if (query.tokenAddress && query.chain) result = await dexscreenerBestPair(query.chain, query.tokenAddress);
      else if (query.search) result = await dexscreenerSearch(query.search);
      else throw new Error("DexScreener evidence requires both query.chain and query.tokenAddress.");
      break;
    case "defillama": {
      const metric = rule.metric.trim();
      if (metric === "price") {
        if (!query.chain || !query.tokenAddress) throw new Error("DeFiLlama price evidence requires query.chain and query.tokenAddress.");
        result = await defiLlamaCoinPriceAt(query.chain, query.tokenAddress, observationTime);
      } else if (metric === "rwa_total_tvl") {
        result = await defiLlamaRwaOverview();
      } else if (metric === "pool_apy") {
        if (!query.poolId) throw new Error("DeFiLlama yield evidence requires query.poolId.");
        result = await defiLlamaPoolApy(query.poolId, observationTime);
      } else if (metric === "change_1d" || metric === "change_7d") {
        if (!query.protocol) throw new Error("DeFiLlama evidence requires query.protocol.");
        result = await defiLlamaRwaOverview(query.protocol);
      } else {
        if (!query.protocol) throw new Error("DeFiLlama evidence requires query.protocol.");
        result = await defiLlamaProtocolTvl(query.protocol);
      }
      break;
    }
    case "football-data":
      if (!query.matchId) throw new Error("football-data evidence requires query.matchId.");
      result = await footballDataMatch(query.matchId);
      break;
    case "api-nba":
      if (!query.matchId) throw new Error("api-nba evidence requires query.matchId.");
      result = await nbaGame(query.matchId);
      break;
    case "api-american-football":
      if (!query.matchId) throw new Error("NFL evidence requires query.matchId.");
      result = await nflGame(query.matchId);
      break;
    case "livetennisapi":
      if (!query.matchId) throw new Error("Tennis evidence requires query.matchId.");
      result = await tennisMatch(query.matchId);
      break;
    case "api-mma":
      if (!query.matchId) throw new Error("UFC evidence requires query.matchId.");
      result = await mmaFight(query.matchId);
      break;
    case "api-rugby":
      if (!query.matchId) throw new Error("Rugby evidence requires query.matchId.");
      result = await rugbyGame(query.matchId);
      break;
    case HIGHLIGHTLY_SOCCER_SOURCE:
      if (!query.matchId) throw new Error("Highlightly soccer evidence requires query.matchId.");
      result = await soccerMatch(query.matchId);
      break;
    case HIGHLIGHTLY_NHL_SOURCE:
      if (!query.matchId) throw new Error("NHL evidence requires query.matchId.");
      result = await nhlGame(query.matchId);
      break;
    case HIGHLIGHTLY_NCAAB_SOURCE:
      if (!query.matchId) throw new Error("College basketball evidence requires query.matchId.");
      result = await ncaabGame(query.matchId);
      break;
    case "cricketdata":
      if (!query.externalId) throw new Error("Cricket evidence requires query.externalId.");
      result = await cricketMatchInfo(query.externalId);
      break;
    case "jolpica-f1":
      if (!query.season || !query.round) throw new Error("Formula 1 evidence requires query.season and query.round.");
      result = await f1RaceResults(query.season, query.round);
      break;
    case "coinmarketcap-rwa":
      // Both check that the quote is fresh for the observation time; a stale or late quote is refused.
      if (rule.metric.trim() === "market_cap") {
        if (!query.cmcSlug) throw new Error("CoinMarketCap coin evidence requires query.cmcSlug.");
        result = await cmcCoinQuoteEvidence(query.cmcSlug, observationTime);
      } else if (rule.metric.trim() === "category_market_cap") {
        if (!query.cmcCategory) throw new Error("CoinMarketCap category evidence requires query.cmcCategory.");
        result = await cmcCategoryEvidence(query.cmcCategory, observationTime);
      } else if (rule.metric.trim() === "tokenized_market_cap_lead") {
        if (!query.rwaSlug || !query.versusRwaSlug) throw new Error("CoinMarketCap head-to-head evidence requires query.rwaSlug and query.versusRwaSlug.");
        result = await cmcRwaLeadEvidence(query.rwaSlug, query.versusRwaSlug, observationTime);
      } else {
        if (!query.rwaSlug) throw new Error("CoinMarketCap RWA evidence requires query.rwaSlug.");
        result = await cmcRwaQuoteEvidence(query.rwaSlug, observationTime);
      }
      break;
    case CMC_MARKET_SOURCE:
      // The figure is accepted only when CoinMarketCap's own time for it is close to the observation time.
      result = await cmcMarketEvidence(rule.metric.trim(), { cmcSlug: query.cmcSlug, versusCmcSlug: query.versusCmcSlug }, observationTime);
      break;
    case "rwapipe":
      if (!query.fundSymbol) throw new Error("RWA Pipe evidence requires query.fundSymbol.");
      // Refused when read too long after the observation time: RWA Pipe has no timestamps or history. Then the bot's own
      // stored feed readings settle it if one on each side of the observation time agrees; else the refusal stands.
      try {
        result = await rwaPipeFundEvidence(query.fundSymbol, observationTime);
      } catch (error) {
        if (!(error instanceof Error && /^Too late to read RWA Pipe/.test(error.message))) throw error;
        const stored = await rwaPipeStoredEvidence(query.fundSymbol, rule.metric.trim(), observationTime);
        if (!stored) throw error;
        result = stored;
      }
      break;
    case "assetclaw":
      if (!query.tokenAddress) throw new Error("AssetClaw evidence requires query.tokenAddress.");
      // Median-price markets read hourly candles (history kept), so they can be read any time after the window;
      // live figures (price, volume, liquidity, holders) are refused when read too far from the observation time.
      result = await assetClawEvidence({ metric: rule.metric, tokenAddress: query.tokenAddress, poolAddress: query.poolAddress, observationMs: observationTime });
      break;
    case "assetchain":
      if (!query.tokenAddress) throw new Error("Asset Chain evidence requires query.tokenAddress.");
      if ((ASSET_CHAIN_POOL_METRICS as readonly string[]).includes(rule.metric.trim())) {
        if (!query.poolAddress || !query.quoteCoinId) throw new Error("Asset Chain pool evidence requires query.poolAddress and query.quoteCoinId.");
        // The quote token's USD price at the same observation time, from CoinGecko's history.
        const quote = await coingeckoHistoricalPrice(query.quoteCoinId, "usd", rule.observationTime);
        const quoteUsd = Number((quote.data as { market_data?: { current_price?: { usd?: unknown } } }).market_data?.current_price?.usd);
        result = await assetChainPoolEvidence({
          tokenAddress: query.tokenAddress, poolAddress: query.poolAddress, tokenSymbol: query.tokenSymbol, quoteUsd, observationMs: observationTime,
        });
        result = { ...result, data: { ...result.data, quote_price_source: quote.sourceUrl } };
      } else {
        result = await assetChainTokenEvidence(query.tokenAddress, observationTime, query.tokenSymbol);
      }
      break;
    case "sportmonks":
      if (!query.date) throw new Error("Sportmonks evidence requires query.date.");
      result = await sportmonksFixturesByDate(query.date);
      break;
    case "api-football":
      if (!query.date) throw new Error("API-Football evidence requires query.date.");
      result = await apiFootballFixtures(query.date, query.league, query.season);
      break;
    case "fred":
      if (!query.seriesId) throw new Error("FRED evidence requires query.seriesId.");
      result = await fredObservations(query.seriesId, query.start, query.end, query.units);
      break;
    case "bls":
      if (!query.seriesId || !query.blsMeasure || !query.periodYear || !query.periodMonth) {
        throw new Error("BLS evidence requires query.seriesId, query.blsMeasure, query.periodYear and query.periodMonth.");
      }
      // Throws (no evidence, market waits) until BLS has published the market's month.
      result = await blsEvidence(query.seriesId, query.blsMeasure as BlsMeasure, query.periodYear, query.periodMonth);
      break;
    case "exchangerate":
      if (!query.base || !query.quote) throw new Error("ExchangeRate-API evidence requires query.base and query.quote.");
      result = await exchangeRateLatest(query.base, query.quote);
      break;
    case "imf":
      if (!query.indicator || !query.country || !query.year) throw new Error("IMF evidence requires query.indicator, query.country and query.year.");
      result = await imfDataMapper(query.indicator, query.country);
      break;
    case "world-bank":
      if (!query.country || !query.indicator) throw new Error("World Bank evidence requires query.country and query.indicator.");
      result = await worldBankIndicator(query.country, query.indicator, query.dateRange);
      break;
    case "gdelt":
      if (!query.search || !query.timespan) throw new Error("GDELT evidence requires query.search and query.timespan.");
      if (!Array.isArray(query.requiredTerms) || query.requiredTerms.length < 2) {
        throw new Error("GDELT evidence requires at least two market-specific query.requiredTerms; refusing to count unverified search results.");
      }
      const requiredTerms = query.requiredTerms.map((term) => term.trim().toLocaleLowerCase("en"))
        .filter(Boolean);
      if (requiredTerms.length !== query.requiredTerms.length || new Set(requiredTerms).size !== requiredTerms.length ||
          requiredTerms.some((term) => term.length < 2 || term.length > 60)) {
        throw new Error("GDELT query.requiredTerms must contain 2 to 10 unique terms of 2 to 60 characters.");
      }
      const duration = query.timespan === "15min" ? 15 * 60_000 : (() => {
        const match = /^(\d+)(min|h|hours|d|days|w|weeks|m|months)$/.exec(query.timespan!);
        if (!match) throw new Error("GDELT timespan cannot be converted to an observation window.");
        const amount = Number(match[1]);
        const unitMs: Record<string, number> = {
          min: 60_000, h: 3_600_000, hours: 3_600_000, d: 86_400_000, days: 86_400_000,
          w: 604_800_000, weeks: 604_800_000, m: 2_592_000_000, months: 2_592_000_000,
        };
        return amount * unitMs[match[2]];
      })();
      const windowEnd = new Date(observationTime).toISOString();
      const windowStart = new Date(observationTime - duration).toISOString();
      const gdeltResult = await gdeltArticlesInWindow(query.search, query.maxRecords ?? 25, windowStart, windowEnd);
      const articles = gdeltResult.data.articles ?? [];
      // GDELT search results are candidates, not proof. Count an article only
      // when every configured market term appears in its title. Source-country
      // metadata is deliberately not treated as article geography or relevance.
      const relevantArticles = filterGdeltArticlesByRequiredTerms(articles, requiredTerms);
      result = {
        ...gdeltResult,
        data: {
          ...gdeltResult.data,
          relevant_articles: relevantArticles,
          relevance_filter: { method: "title_contains_all_required_terms", required_terms: requiredTerms },
          requested_observation_time: new Date(observationTime).toISOString(),
          observation_window_start: windowStart,
          observation_window_end: windowEnd,
        },
      };
      break;
    case "open-meteo":
      if (query.latitude === undefined || query.longitude === undefined || !query.startDate || !query.endDate) {
        throw new Error("Open-Meteo evidence requires query.latitude, query.longitude, query.startDate and query.endDate.");
      }
      // Milestone 3 kinds (heat, rain, air quality, waves, river) read the single day; older weather markets are unchanged.
      result = query.kind
        ? await openMeteoDayEvidence(query.kind as OpenMeteoKind, query.latitude, query.longitude, query.startDate)
        : await openMeteoHistorical(query.latitude, query.longitude, query.startDate, query.endDate);
      break;
    case "ngnmarket":
      if (!query.stockIndex) throw new Error("NGN Market evidence requires query.stockIndex.");
      // The All-Share reads its dated closes; other indices are refused once the next NGX session has opened.
      result = await ngnMarketEvidence(query.stockIndex, rule.metric.trim(), observationTime);
      break;
    case "mansa":
      if (!query.exchangeCode || (!query.indexName && !query.ticker)) throw new Error("Mansa evidence requires query.exchangeCode and query.indexName or query.ticker.");
      // Latest value only: refused when read more than 50 minutes after the observation time.
      result = await mansaEvidence({ exchangeCode: query.exchangeCode, indexName: query.indexName, ticker: query.ticker }, observationTime);
      break;
    case "afriflux":
      if (!query.venue || !query.startDate) throw new Error("AfriFlux evidence requires query.venue and query.startDate.");
      // Throws until AfriFlux marks every day complete, so the market is retried rather than settled on a partial day.
      // Weekly markets (and head-to-heads) read their whole period; older one-day markets read their one day.
      result = (query.endDate && query.endDate !== query.startDate) || query.versusVenue
        ? await afrifluxPeriodEvidence(query.venue, query.startDate, query.endDate ?? query.startDate, query.versusVenue)
        : await afrifluxDayEvidence(query.venue, query.startDate);
      break;
    case "usgs":
      if (!query.startDate || !query.endDate || query.minMagnitude === undefined) {
        throw new Error("USGS evidence requires query.startDate, query.endDate and query.minMagnitude.");
      }
      result = await usgsCount(query.startDate, query.endDate, query.minMagnitude, regionBboxOf(query as Record<string, unknown>));
      break;
    case "nasa-firms": {
      if (!query.country || !query.startDate || !query.endDate) throw new Error("NASA FIRMS evidence requires query.country, query.startDate and query.endDate.");
      const days = Math.round((Date.parse(query.endDate) - Date.parse(query.startDate)) / 86_400_000) + 1;
      result = await firmsCount(query.country, query.startDate, days);
      break;
    }
    case "wikipedia": {
      if (!query.article || !query.startDate || !query.endDate) throw new Error("Wikipedia evidence requires query.article, query.startDate and query.endDate.");
      const main = await wikipediaViews(query.article, query.startDate, query.endDate);
      if (query.versusArticle) {
        // Head-to-head: the market settles on the first page's lead over the second (above 0 = more views).
        const versus = await wikipediaViews(query.versusArticle, query.startDate, query.endDate);
        result = {
          ...main,
          contentHash: createHash("sha256").update(main.contentHash + versus.contentHash).digest("hex"),
          data: { ...main.data, versusArticle: query.versusArticle, versusViews: versus.data.views, views_lead: main.data.views - versus.data.views },
        };
      } else {
        result = main;
      }
      break;
    }
    case ASSET_CHAIN_NETWORK_SOURCE:
      if (!query.startDate || !query.endDate) throw new Error("Asset Chain network evidence requires query.startDate and query.endDate.");
      // Throws (no evidence, market waits) until the day is over and the source has filed it.
      result = await assetChainNetworkEvidence(rule.metric, query.startDate, query.endDate);
      break;
    default:
      throw new Error("No collector is implemented for this provider.");
  }

  // DeFiLlama TVL figures (protocol TVL, its 1- and 7-day change, and total RWA TVL) are latest-only and refresh about
  // hourly. Reading one long after the observation time would settle the market on a later value, so such a reading
  // is refused; the market is retried and, if still late, raised for manual review. (Prices and pool yields use history and are exempt.)
  if (selected === "defillama" && rule.metric.trim() !== "price" && rule.metric.trim() !== "pool_apy" &&
      Date.now() - observationTime > DEFILLAMA_LATEST_MAX_DELAY_MS) {
    throw new Error("Too late to read DeFiLlama's latest TVL for this observation time (no history on this endpoint); manual review needed.");
  }

  // ExchangeRate-API's free plan publishes one rate a day (just after 00:00 UTC). A currency market that closes late in
  // the UTC day (the "next daily rate" markets close at 23:30) settles on the first update published after it closed,
  // never on the rate that was already known while it was open. Older markets closing at other hours keep their rule.
  if (selected === "exchangerate" && new Date(observationTime).getUTCHours() >= 22) {
    const published = Date.parse(String((result.data as { provider_last_update?: unknown }).provider_last_update ?? ""));
    if (!Number.isFinite(published) || published < observationTime) {
      throw new Error("ExchangeRate-API has not published the next daily rate yet; waiting for it.");
    }
  }

  const normalizedValue = extractMetricValue(selected, result.data, rule.metric, (query ?? {}) as Record<string, unknown>);
  // Second source (Frankfurter, ECB rates) for the pairs it covers: a disagreement goes to validators, never settles.
  if (selected === "exchangerate" && normalizedValue !== null) {
    const reading = result.data as { base_code?: unknown; quote_code?: unknown; rate?: unknown; provider_last_update?: unknown };
    const base = String(reading.base_code ?? ""), quote = String(reading.quote_code ?? "");
    if (frankfurterCovers(base, quote)) {
      const day = String(reading.provider_last_update ?? "").slice(0, 10);
      const second = await frankfurterRate(base, quote, day);
      if (second !== null && !ratesAgree(Number(reading.rate), second)) {
        throw new Error(`ExchangeRate-API (${reading.rate}) and Frankfurter (${second}) disagree on ${base}/${quote} by more than 1%; manual review needed.`);
      }
    }
  }
  // Deep audit D4: a CoinGecko price market also reads DeFiLlama's price for the same coin and moment. The two must be
  // within 1% and give the same answer, or nothing is recorded and validators check by hand. A coin DeFiLlama doesn't
  // price is noted in the evidence and settles on CoinGecko alone; DeFiLlama being unreachable means a retry.
  let secondSource: Record<string, unknown> | null = null;
  if (selected === "coingecko" && query.coinId && isPointUsdPrice(rule.metric, query.vsCurrency) && normalizedValue !== null) {
    const second = await defiLlamaCoingeckoPriceAt(query.coinId, observationTime);
    if (second === null) {
      secondSource = { second_source: "defillama", second_source_status: "not covered for this coin" };
    } else {
      const comparison = (rule as { comparison?: unknown }).comparison;
      const targetValue = Number((rule as { targetValue?: unknown }).targetValue);
      const check = typeof comparison === "string" && Number.isFinite(targetValue)
        ? pricesAgree(Number(normalizedValue), second.price, { comparison: comparison as Comparison, targetValue })
        : pricesAgree(Number(normalizedValue), second.price, { comparison: "ABOVE", targetValue: 0 });
      if (!check.agree) {
        throw new Error(`CoinGecko (${normalizedValue}) and DeFiLlama (${second.price}) disagree on ${query.coinId}: ${check.reason}; manual review needed.`);
      }
      secondSource = { second_source: "defillama", second_source_status: "agrees", second_source_price: second.price, second_source_url: second.sourceUrl };
    }
  }
  // A match that is still being played, postponed, or decided only after extra time has no regular-time
  // result yet. Record nothing, so no recommendation is built; the verification worker tries again.
  if (selected === "football-data" && normalizedValue === null) {
    throw new Error("The football match has no final regular-time result yet; no evidence was recorded.");
  }
  if (selected === "api-nba" && normalizedValue === null) {
    throw new Error("The NBA game has no final result yet; no evidence was recorded.");
  }
  if (selected === "livetennisapi" && normalizedValue === null) {
    throw new Error("The tennis match has no settled result for this market yet (not finished, walkover, retirement for a games or sets market, or cancelled); no evidence was recorded.");
  }
  if ((selected === "api-mma" || selected === "api-rugby" || selected === "cricketdata" || selected === "jolpica-f1"
    || selected === HIGHLIGHTLY_SOCCER_SOURCE || selected === HIGHLIGHTLY_NHL_SOURCE || selected === HIGHLIGHTLY_NCAAB_SOURCE) && normalizedValue === null) {
    throw new Error("The event has no final result for this market yet (not finished, postponed or cancelled); no evidence was recorded.");
  }
  if (selected === "api-american-football" && normalizedValue === null) {
    throw new Error("The NFL game has no final result yet (not finished, postponed or cancelled); no evidence was recorded.");
  }
  if ((selected === "ngnmarket" || selected === "mansa") && normalizedValue === null) {
    throw new Error("The stock data source has no value for this market right now; no evidence was recorded.");
  }
  if (selected === "rwapipe" && normalizedValue === null) {
    throw new Error("RWA Pipe has no value for this fund and metric right now; no evidence was recorded.");
  }
  if ((selected === "coinmarketcap-rwa" || selected === CMC_MARKET_SOURCE) && normalizedValue === null) {
    throw new Error("CoinMarketCap has no value for this metric right now; no evidence was recorded.");
  }
  if (selected === "assetclaw" && normalizedValue === null) {
    throw new Error("AssetClaw has no value for this token and metric (no recent trades in its pool, or no figure); no evidence was recorded.");
  }
  if (selected === "imf" && normalizedValue === null) {
    throw new Error(`The IMF has no ${query.indicator} figure for ${query.country} in ${query.year}; no evidence was recorded.`);
  }
  // A FRED market about one day (query.start and query.end): until FRED has filed a value for that day, record nothing
  // and try again, so it never settles on an empty reply.
  if (selected === "fred" && normalizedValue === null && query.start && query.end) {
    throw new Error(`FRED has no value for ${query.seriesId} on ${query.start} yet; no evidence was recorded.`);
  }
  if (selected === "assetchain" && normalizedValue === null) {
    throw new Error("The token has no readable on-chain value for this metric; no evidence was recorded.");
  }
  // Version the historical observation identity so a corrected time-window
  // query never collides with a legacy evidence row containing the wrong window.
  const historicalData = result.data as Record<string, unknown>;
  const contentHash = selected === "coingecko" || selected === "gdelt"
    ? createHash("sha256").update(JSON.stringify({
        version: "historical-observation-v2",
        provider: selected,
        sourceUrl: result.sourceUrl,
        observationTime: new Date(observationTime).toISOString(),
        observationWindowStart: historicalData.observation_window_start ?? null,
        observationWindowEnd: historicalData.observation_window_end ?? null,
        responseHash: result.contentHash,
      })).digest("hex")
    : result.contentHash;
  return {
    provider: selected,
    sourceUrl: result.sourceUrl,
    retrievedAt: result.retrievedAt,
    contentHash,
    rawData: secondSource ? { ...(result.data as Record<string, unknown>), ...secondSource } : result.data,
    metric: rule.metric,
    normalizedValue,
  };
}
