import { afrifluxDayLine, afrifluxKey, afrifluxPairBigEnough } from "./afrifluxProvider.js";
import { NGN_MARKET_SOURCE, fetchNgnMarketSpots, ngnMarketKey, ngnMarketKeyProblem } from "./ngnMarketProvider.js";
import { MANSA_SOURCE, fetchMansaSpots, mansaConfigured } from "./mansaProvider.js";
import { ASSET_CHAIN_NETWORK_SOURCE, assetChainNetworkWeekLine, isAssetChainNetworkMetric } from "./assetChainNetwork.js";
import { categoryQuotaFor, dailyPerCategoryLimit, dailyPerGroupLimit, groupQuotaFor, isDailyTemplate, lagosDayIndex, oppositeTwins, planDailyTemplates, rotateTemplatesForDay, UNLIMITED_PER_CATEGORY } from "./generationLimit.js";
import {
  ASSETCLAW_POOL_METRICS, assetClawTokenEligible, fetchAssetClawListingSnapshot, fetchGenesisCardSnapshot, fetchAssetClawTokenInfo, fetchAssetClawTokenList,
  minLiquidityUsd, minLiquidityUsdFor, type AssetClawListingSnapshot, type AssetClawToken,
} from "./assetClaw.js";
import { z } from "zod";
import { NETWORK } from "../config/network.js";
import { marketProposalSchema, type MarketProposalInput } from "./marketValidation.js";
import {
  createDynamicCandidateHash,
  findActiveCandidateHashes,
  generateWithinNextCategory,
  saveMarketCandidate,
} from "./marketGenerationStore.js";
import { selectProvidersForMarket } from "./marketProviderRouter.js";
import { fetchCoinMarketsByIds } from "./coingeckoBulk.js";
import { coinMetricKind, groupByQuoteCurrency, metricQuoteCurrency, quoteCurrencyOf, supplyFromMarketCap } from "./coinQuote.js";
import { fetchDefiLlamaSpots } from "./rwaDataProviders.js";
import { fetchAssetChainSpots } from "./assetChainTokens.js";
import { fetchFredSpots } from "./fredSpot.js";
import { coingeckoHistoricalPrice, imfDataMapper } from "./dataProviders.js";
import { imfMarketValue } from "./economicsData.js";
import { fetchExchangeRateSpots } from "./exchangeRateProvider.js";
import { CMC_RWA_METRICS, fetchCmcCategories, fetchCmcCoinQuotes, fetchCmcRwaQuotes, findCmcCategory } from "./coinmarketcapRwa.js";
import { CMC_MARKET_LINE_METRICS, CMC_MARKET_SOURCE, fetchCmcMarketSpots, isCmcMarketMetric } from "./coinmarketcapMarket.js";
import { fetchRwaPipeFunds } from "./rwaPipe.js";
import { ASSET_CHAIN_POOL_METRICS, readPoolMarketAt, viemPoolReader } from "./assetChainPool.js";
import { BLS_MEASURES, BLS_RELEASES, fetchBlsLatest, fetchBlsSchedule, monthName, referenceMonthFor, type BlsMeasure, type BlsRelease } from "./blsData.js";
import { viemChainReader } from "./assetChainTokens.js";
import { footballDataMatchesBetween } from "./footballDataProvider.js";
import { nbaGamesOnDate, nbaTeamSeasonStats } from "./nbaProvider.js";
import { nbaSeasonFor, nbaTeamLine, parseNbaGame, parseTeamPointsPerGame, selectFeaturedGames, totalPointsLine, type NbaGame } from "./nbaGames.js";
import { nflGamesOnDate, nflStandings } from "./nflProvider.js";
import { nflFormsFromResults, nflPointsLine, nflSeasonFor, parseNflGame, parseNflStandings, selectFeaturedNflGames, type NflGame, type NflTeamForm } from "./nflGames.js";
import { TENNIS_PAGE_LIMIT, tennisUpcomingMatches } from "./tennisProvider.js";
import { selectExtraFixtures, type ExtraFixture } from "./extraSports.js";
import { MMA_SOURCE, mmaFightsOnDate, parseMmaFight } from "./mmaFights.js";
import { RUGBY_SOURCE, parseRugbyGame, rugbyGamesOnDate } from "./rugbyGames.js";
import { currentWealthLine, lineText } from "./wealthLines.js";
import {
  HIGHLIGHTLY_NCAAB_SOURCE, HIGHLIGHTLY_NHL_SOURCE, HIGHLIGHTLY_SOCCER_COMPETITIONS, HIGHLIGHTLY_SOCCER_SOURCE,
  describeListing, ncaabGamesOn, nhlGamesOn, parseNcaabGames, parseNhlGames, parseSoccerMatches, soccerLeagueId, soccerMatchesOn,
} from "./highlightly.js";
import { CRICKET_SOURCE, cricketLine, cricketSeriesInfo, cricketSeriesList, featuredCricketSeries, parseCricketMatch } from "./cricketMatches.js";
import { F1_SOURCE, f1ConstructorStandings, f1DriverStandings, f1Fixtures, f1Schedule, parseF1ConstructorStandings, parseF1DriverStandings, parseF1Schedule, type F1Constructor, type F1Driver, type F1Race } from "./formulaOne.js";
import { loadReleaseCalendar, mergeReleaseCalendars, nextRelease, type OfficialRelease } from "./officialReleaseCalendar.js";
import { listApprovedReleaseEntries } from "./releaseCalendarStore.js";
import { listScheduledReleaseEntries } from "./releaseSchedules.js";
import { FRED_CHALLENGE_PERIOD_SECONDS } from "./publicationVerification.js";
import { parseTennisMatch, selectFeaturedTennisMatches, tennisGamesLine, type TennisMatch } from "./tennisMatches.js";
import { findActiveMatches, type CandidateQueryExecutor } from "./footballCandidateStore.js";
import {
  FOOTBALL_DATA_COMPETITION_CODES,
  goalsLine,
  recentGoalsByTeam,
  fillMatchText,
  parseFootballDataMatch,
  selectFeaturedMatches,
  utcDayKey,
  type FootballMatch,
} from "./footballDataMatches.js";
import { applyTargetToText, computeDynamicTarget, TARGET_PLACEHOLDER } from "./dynamicThreshold.js";
import { usableLogoUrl } from "./logoPlaceholder.js";
import {
  OPEN_METEO_KINDS, OPEN_METEO_KIND_METRIC, addDays, firmsCount, firmsMapKey, openMeteoRecentLine, usgsCount, wikipediaViews,
  type OpenMeteoKind,
} from "./regionalProviders.js";

/**
 * Validators have a 3-hour window after a market closes (the on-chain challenge period).
 * The API recommendation is prepared at resolveAfterMinutes, so it must land well inside that window.
 */
export const MAX_RESOLUTION_DELAY_MINUTES = 90;
/**
 * A football match is only over about two hours after kickoff, so match markets cannot resolve within 90
 * minutes of closing. Their whole close-to-resolution span is capped here instead, still inside the 3-hour window.
 */
export const SPORTS_MAX_RESOLUTION_DELAY_MINUTES = 150;
/** NFL and tennis markets: long games, and a 6-hour validator window (see LONG_SPORTS_CHALLENGE_PERIOD_SECONDS). */
export const LONG_SPORTS_MAX_RESOLUTION_DELAY_MINUTES = 330;
export const NFL_MAX_RESOLUTION_DELAY_MINUTES = LONG_SPORTS_MAX_RESOLUTION_DELAY_MINUTES;
/**
 * Weather markets (Open-Meteo) are about tomorrow's whole day (UTC): they close at 23:30 UTC the night before and are
 * read once the day is over, at most 26.5 hours later. They get the 24-hour validator window, which the night rule
 * always moves to 11:00 Lagos the morning after (a 23:30 close puts the deadline in the night).
 */
export const WEATHER_MAX_RESOLUTION_DELAY_MINUTES = 1590;
const WEATHER_SOURCE = "open-meteo";
/**
 * AfriFlux (Regional): weekly only (owner, 14 Dec 2026), so the free credits last. An app's money in this week against
 * its own week before ("inflow_usd", percent_from_spot), or two apps against each other ("inflow_lead", a fixed 0 and
 * query.versusVenue).
 */
const AFRIFLUX_SOURCE = "afriflux";
const AFRIFLUX_TEMPLATE_METRICS = ["inflow_usd", "inflow_lead"];
/** Markets about one whole UTC day (tomorrow): close at 23:30 the night before, read after the day ends. */
const DAY_SOURCES = new Set([WEATHER_SOURCE]);
/** Sources whose markets count something over one whole UTC day (window "day"). */
const WINDOW_SOURCES = new Set(["usgs", "nasa-firms", "wikipedia", AFRIFLUX_SOURCE, ASSET_CHAIN_NETWORK_SOURCE]);

/** Pure: a metric worked out over the 24 hours before its reading (so that whole day must come after staking). */
export function readsOverLastDay(metric: string): boolean {
  const name = metric.trim();
  return /_change_24h_pct$/.test(name) || /\.(average_price_24h|total_volume)\./.test(name)
    || ["whale_trades_24h", "nft_mints_24h", "nft_sales_24h", "transfers_24h", "volume_24h_usd", "change_1d"].includes(name);
}

/** Pure: a metric worked out over the 7 days before its reading. */
export function readsOverLastWeek(metric: string): boolean {
  const name = metric.trim();
  return /_7d$/.test(name) || name === "change_7d";
}
/** Sources whose price can settle a month-end or year-end market (read at the close). */
// NGN Market (27 Dec 2026): the All-Share Index at month end, read from its dated daily closes.
// CoinMarketCap RWA (owner, 28 Dec 2026): tokenised gold and a treasury category at month end, read at the close.
const PERIOD_PRICE_SOURCES = new Set(["coingecko", "exchangerate", "rwapipe", "ngnmarket", "coinmarketcap-rwa"]);
const NFL_SOURCE = "api-american-football";
const TENNIS_SOURCE = "livetennisapi";
/** Both tennis players must be ranked in this top group, and one in its top half (top 100, one in the top 50). */
const TENNIS_MAX_RANKING = 100;
/** Candidates close at a fixed time; shorter windows are often gone before a human can review them. */
const MIN_REVIEWABLE_CLOSE_MINUTES = 180;
/** A market with a fixed daily close time is skipped for the day if it would be open for less than this. */
export const MIN_OPEN_MINUTES = 180;

/**
 * Match templates: one market is generated for each featured upcoming football match or NBA game. All
 * minutes are relative to kickoff / tip-off. The market closes shortly before the start, the result is read
 * once the game is over, and the recommendation is prepared a little after that.
 * `competitions` is for football only; NBA templates leave it out and cover every NBA game.
 */
const fixtureSettingsSchema = z.object({
  competitions: z.array(z.enum(FOOTBALL_DATA_COMPETITION_CODES)).min(1).max(12).optional(),
  lookaheadHours: z.number().int().min(6).max(168).optional(),
  // Football: finals, World Cup, Euros and Champions League knockout matches open this far ahead (Milestone 3: 7 days).
  bigEventLookaheadHours: z.number().int().min(6).max(168).optional(),
  minLeadHours: z.number().min(1).max(48).optional(),
  // The most matches one UTC kickoff day may have for this template.
  maxPerDay: z.number().int().min(1).max(30).optional(),
  // How many of the two teams must be big clubs (0 to 2); for NBA, big teams. A Champions League match always counts when this is 1 or less.
  minBigClubs: z.number().int().min(0).max(2).optional(),
  closeMinutesBeforeKickoff: z.number().int().min(5).max(120).optional(),
  observeMinutesAfterKickoff: z.number().int().min(100).max(240).optional(),
  resolveMinutesAfterKickoff: z.number().int().min(105).max(300).optional(),
}).strict();

export type FixtureSettings = Required<z.infer<typeof fixtureSettingsSchema>>;

/** Sports sources that have match templates, and the sport each one serves. */
const FIXTURE_SPORT_BY_SOURCE: Record<string, "football" | "basketball" | "american-football" | "tennis" | "cricket" | "mma" | "rugby" | "formula-1" | "hockey"> = {
  "football-data": "football",
  "api-nba": "basketball",
  [NFL_SOURCE]: "american-football",
  [TENNIS_SOURCE]: "tennis",
  [CRICKET_SOURCE]: "cricket",
  [MMA_SOURCE]: "mma",
  [RUGBY_SOURCE]: "rugby",
  [F1_SOURCE]: "formula-1",
  [HIGHLIGHTLY_SOCCER_SOURCE]: "football",
  [HIGHLIGHTLY_NHL_SOURCE]: "hockey",
  [HIGHLIGHTLY_NCAAB_SOURCE]: "basketball",
};
/**
 * Sports added 16 Dec 2026 (owner): loaded and chosen through the shared fixture list (extraSports.ts). Highlightly
 * (22 Dec 2026): the extra soccer competitions and NHL games go the same way.
 */
const EXTRA_SPORT_SOURCES = new Set([CRICKET_SOURCE, MMA_SOURCE, RUGBY_SOURCE, F1_SOURCE, HIGHLIGHTLY_SOCCER_SOURCE, HIGHLIGHTLY_NHL_SOURCE, HIGHLIGHTLY_NCAAB_SOURCE]);
/** Sources whose markets run long or publish results later: the long sports window. */
const LONG_FIXTURE_SOURCES = new Set([NFL_SOURCE, TENNIS_SOURCE, CRICKET_SOURCE, MMA_SOURCE, F1_SOURCE, HIGHLIGHTLY_NHL_SOURCE, HIGHLIGHTLY_NCAAB_SOURCE]);

/**
 * Defaults depend on the metric. The match-result markets (winner, draw) cover every match that has a big
 * club: up to 20 a day. The goals markets are for the biggest games only: both teams big, up to 6 a day.
 * Look ahead 4 days so the weekend slate can be reviewed early in the week.
 *
 * NBA games are decided about two and a half hours after tip-off, and validators' 3-hour window starts when
 * the market closes, so the NBA market closes 5 minutes before tip-off, is first checked 140 minutes after it
 * and resolves at 145 minutes. It covers every game, up to 8 a day (4 for the points-total market, big
 * teams only), which keeps the 100-requests-a-day API-Sports free plan comfortably under its limit.
 */
export function normalizeFixtureSettings(
  input: z.infer<typeof fixtureSettingsSchema>,
  metric = "home_win",
  sourceId = "football-data",
): FixtureSettings {
  // NFL (API-Sports American Football): games on Thursday, Sunday and Monday (plus Saturdays late in the season).
  // A game lasts about 3 hours 15 minutes, so the result is read 220 minutes after kickoff (overtime included) and
  // the market resolves at 235. Winner markets cover every game (a Sunday has up to about 14); points markets
  // fewer. Generator runs read the whole season and the standings in two requests, far inside the free plan.
  // Tennis (Live Tennis API, free plan): ATP and WTA singles. The order of play is published about a day ahead, so
  // the look-ahead is 48 hours. Start times after the first match on a court are estimates and a match can start
  // early, so the market closes 60 minutes before the scheduled start. A best-of-five match can run 4 to 5 hours, so
  // the result is first read 240 minutes after the scheduled start and the bot keeps trying after that.
  // Sports added 16 Dec 2026. T20 cricket lasts about 3.5 hours; a UFC card runs 4 to 5 hours from its first fight
  // (the bot keeps trying after the first read); a rugby game about 2 hours; a Formula 1 race about 2 hours, and
  // Jolpica publishes the classification a little later.
  const source = sourceId.trim().toLowerCase();
  if (EXTRA_SPORT_SOURCES.has(source)) {
    const timing: Record<string, [number, number, number, number, number]> = {
      // [lookaheadHours, maxPerDay, closeBefore, observeAfter, resolveAfter]
      [CRICKET_SOURCE]: [48, 3, 10, 230, 245],
      [MMA_SOURCE]: [96, 3, 5, 240, 255],
      [RUGBY_SOURCE]: [72, 4, 5, 115, 125],
      [F1_SOURCE]: [96, 3, 10, 180, 195],
      // Soccer: about 2 hours with half-time and stoppages; NHL: about 2.5 hours, overtime and shootout included.
      [HIGHLIGHTLY_SOCCER_SOURCE]: [48, 8, 5, 125, 140],
      [HIGHLIGHTLY_NHL_SOURCE]: [48, 4, 5, 200, 215],
      // College basketball: two 20-minute halves, about 2 hours with overtime.
      [HIGHLIGHTLY_NCAAB_SOURCE]: [48, 3, 5, 150, 165],
    };
    const [lookahead, perDay, close, observe, resolve] = timing[source]!;
    return {
      competitions: [],
      lookaheadHours: input.lookaheadHours ?? lookahead,
      bigEventLookaheadHours: input.bigEventLookaheadHours ?? input.lookaheadHours ?? lookahead,
      minLeadHours: input.minLeadHours ?? 6,
      maxPerDay: input.maxPerDay ?? perDay,
      minBigClubs: input.minBigClubs ?? 0,
      closeMinutesBeforeKickoff: input.closeMinutesBeforeKickoff ?? close,
      observeMinutesAfterKickoff: input.observeMinutesAfterKickoff ?? observe,
      resolveMinutesAfterKickoff: input.resolveMinutesAfterKickoff ?? resolve,
    };
  }
  if (sourceId.trim().toLowerCase() === TENNIS_SOURCE) {
    const winner = metric === "home_win" || metric === "away_win";
    return {
      competitions: [],
      lookaheadHours: input.lookaheadHours ?? 48,
      bigEventLookaheadHours: input.bigEventLookaheadHours ?? input.lookaheadHours ?? 48,
      minLeadHours: input.minLeadHours ?? 6,
      maxPerDay: input.maxPerDay ?? (winner ? 8 : 4),
      minBigClubs: input.minBigClubs ?? 0,
      closeMinutesBeforeKickoff: input.closeMinutesBeforeKickoff ?? 60,
      observeMinutesAfterKickoff: input.observeMinutesAfterKickoff ?? 240,
      resolveMinutesAfterKickoff: input.resolveMinutesAfterKickoff ?? 255,
    };
  }
  if (sourceId.trim().toLowerCase() === NFL_SOURCE) {
    const winner = metric === "home_win" || metric === "away_win";
    return {
      competitions: [],
      lookaheadHours: input.lookaheadHours ?? 96,
      bigEventLookaheadHours: input.bigEventLookaheadHours ?? input.lookaheadHours ?? 96,
      minLeadHours: input.minLeadHours ?? 6,
      maxPerDay: input.maxPerDay ?? (winner ? 16 : 6),
      minBigClubs: input.minBigClubs ?? 0,
      closeMinutesBeforeKickoff: input.closeMinutesBeforeKickoff ?? 5,
      observeMinutesAfterKickoff: input.observeMinutesAfterKickoff ?? 220,
      resolveMinutesAfterKickoff: input.resolveMinutesAfterKickoff ?? 235,
    };
  }
  if (sourceId.trim().toLowerCase() === "api-nba") {
    const extra = metric === "total_points";
    return {
      competitions: [],
      lookaheadHours: input.lookaheadHours ?? 48,
      bigEventLookaheadHours: input.bigEventLookaheadHours ?? input.lookaheadHours ?? 48,
      minLeadHours: input.minLeadHours ?? 6,
      maxPerDay: input.maxPerDay ?? (extra ? 4 : 8),
      minBigClubs: input.minBigClubs ?? (extra ? 1 : 0),
      closeMinutesBeforeKickoff: input.closeMinutesBeforeKickoff ?? 5,
      observeMinutesAfterKickoff: input.observeMinutesAfterKickoff ?? 140,
      resolveMinutesAfterKickoff: input.resolveMinutesAfterKickoff ?? 145,
    };
  }
  const extra = metric === "total_goals" || metric === "both_teams_score";
  return {
    competitions: input.competitions ?? [],
    lookaheadHours: input.lookaheadHours ?? 96,
    bigEventLookaheadHours: input.bigEventLookaheadHours ?? input.lookaheadHours ?? 96,
    minLeadHours: input.minLeadHours ?? 6,
    maxPerDay: input.maxPerDay ?? (extra ? 6 : 20),
    minBigClubs: input.minBigClubs ?? (extra ? 2 : 1),
    closeMinutesBeforeKickoff: input.closeMinutesBeforeKickoff ?? 10,
    observeMinutesAfterKickoff: input.observeMinutesAfterKickoff ?? 115,
    resolveMinutesAfterKickoff: input.resolveMinutesAfterKickoff ?? 125,
  };
}

const generationTemplateSchema = z.object({
  id: z.string().trim().min(1).max(100),
  category: z.enum(["Digital Assets", "Sports", "Economics", "RWA", "Regional"]),
  question: z.string().trim().min(15).max(240),
  description: z.string().trim().min(20).max(2000),
  sport: z.enum(["football", "basketball", "tennis", "american-football", "cricket", "mma", "rugby", "formula-1", "hockey"]).optional(),
  dateOffsetDays: z.number().int().min(1).max(30).optional(),
  sourceId: z.string().trim().min(1).max(80),
  metric: z.string().trim().min(1).max(200),
  comparison: z.enum(["ABOVE", "AT_LEAST", "BELOW", "EQUALS"]),
  // A fixed target, or (with targetMode "percent_from_spot") a target worked out from the live value.
  targetValue: z.number().finite().optional(),
  // "team_average" (NBA points markets only): each game's line is both teams' season scoring averages added up.
  // "format_line" (tennis total_games; cricket runs and wickets): each match's line comes from its format.
  targetMode: z.enum(["fixed", "percent_from_spot", "team_average", "format_line"]).optional(),
  targetOffsetPercent: z.number().finite().min(-50).max(50).optional(),
  targetRounding: z.number().finite().positive().optional(),
  // Official-calendar FRED templates only: the line is half a rounding step above the newest published figure.
  targetHalfStep: z.boolean().optional(),
  // "Has it gone up / down since the market opened?" markets (offset 0): the target is the exact starting value, and
  // if the value has not changed at all the validators are asked to refund everyone instead of NO.
  refundIfUnchanged: z.boolean().optional(),
  // FRED daily series only (owner, 19 Dec 2026): the market is about the value FRED files under the day staking closes
  // ({{observationDay}}, its UTC date; staking closes before US trading opens), not whatever is newest when it settles.
  // The figure is read a day later and settlement waits until FRED has filed that day. Markets open only for a Monday
  // to Thursday figure, so FRED has it the next business day, well inside the validators' 48 hours.
  observeFredDay: z.boolean().optional(),
  currency: z.string().trim().min(1).max(12).optional(),
  query: z.record(z.string(), z.unknown()),
  // Generated every day whatever MARKET_GENERATION_DAILY_PER_GROUP says, and not counted in its group's quota
  // (owner's decision for the AssetClaw partner tokens SHALOM and WNT).
  alwaysGenerate: z.boolean().optional(),
  // Opens Monday to Friday only (Lagos time), for markets on things that trade only on weekdays (tokenized stocks).
  weekdaysOnly: z.boolean().optional(),
  // Count markets (USGS earthquakes, NASA FIRMS fires, Wikipedia views, AfriFlux): "day", tomorrow's whole UTC day.
  // Staking closes at 23:30 UTC the night before, so nothing that is counted has happened while people can still stake
  // (19 Dec 2026: a week counted from the day the market opened let late stakers see most of the answer).
  // Month-end and year-end price markets (CoinGecko, ExchangeRate-API, RWA Pipe) read the value at 23:30 UTC on the
  // period's last day.
  window: z.enum(["day", "month", "year"]).optional(),
  // Staking stops this many minutes before the value is read (closeAfterMinutes, closeAtUtc or the window's end), so
  // the reading always has time to move after the last stake. A figure over the last 24 hours (an average, a volume, a
  // median, a count) needs at least 1440, so its whole window comes after staking. At most 1440: anyone can close a
  // market once staking ends, and validators then have 48 hours, so the figure must be ready well within that.
  stakingCutoffMinutes: z.number().int().min(0).max(1440).optional(),
  // A "day" window template opens only on this Lagos weekday (0 Sunday to 6 Saturday), for a market about the next
  // day: AfriFlux keeps to one market a week per app, so its free credits last (owner, 14 Dec 2026).
  openOnLagosWeekday: z.number().int().min(0).max(6).optional(),
  // RWA > Wealth (owner, 22 Dec 2026): the line ({{line}} in the text) is the one the Support admin set for this week
  // for this person; with no line set, no market opens. Validator-decided (official-release) with a weekly close.
  supportLine: z.object({ key: z.string().regex(/^[a-z][a-z-]{1,40}$/) }).strict().optional(),
  // AssetClaw pool templates only: instead of one token, the bot picks the deepest verified Asset Chain tokens that pass
  // the thin-pool guard (and have no template of their own) and makes this market for each, up to `count`. The
  // question and description may use {{symbol}}; the query has no tokenAddress.
  discover: z.object({ count: z.number().int().min(1).max(20) }).strict().optional(),
  // For football match templates (see `fixtures`) the close and resolution times come from each match's
  // kickoff, so these two numbers are not used to schedule it; they only identify the template.
  closeAfterMinutes: z.number().int().min(5).max(525600),
  resolveAfterMinutes: z.number().int().min(6).max(525600),
  // Optional fixed daily close time (UTC, "HH:MM"). The market then closes at exactly that clock time
  // today, and resolves (resolveAfterMinutes - closeAfterMinutes) minutes later.
  closeAtUtc: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "closeAtUtc must be a UTC time such as 18:00.").optional(),
  // Makes this a football match template. The question and description may use {{homeTeam}}, {{awayTeam}},
  // {{competition}} and {{kickoff}}.
  fixtures: fixtureSettingsSchema.optional(),
  // Makes this an official-release template (US BLS reports): one market per scheduled release, closing just before it
  // and settling just after it on the figure for the month the release covers. The question may use {{period}}.
  release: z.union([
    z.object({
      calendar: z.literal("bls"),
      event: z.enum(BLS_RELEASES),
      /** How far ahead a market opens before its release. */
      lookaheadDays: z.number().int().min(1).max(31).optional(),
    }).strict(),
    // An announcement listed in config/release-calendar.json (FOMC decisions, BEA GDP, ...), read from FRED.
    z.object({
      calendar: z.literal("official"),
      event: z.string().trim().min(3).max(80),
      // Up to 90 days, so a market on a twice-yearly publication (the IMF's World Economic Outlook) is long-dated.
      lookaheadDays: z.number().int().min(1).max(90).optional(),
      /** Minutes before the announcement the market closes (default 10). */
      closeBeforeMinutes: z.number().int().min(5).max(180).optional(),
      /** Minutes after the announcement the figure is first read (default 60). FRED can take until the next day. */
      observeAfterMinutes: z.number().int().min(5).max(1320).optional(),
    }).strict(),
  ]).optional(),
}).strict().superRefine((template, context) => {
  if (template.discover !== undefined) {
    const poolMetric = template.sourceId.trim().toLowerCase() === "assetclaw"
      && (ASSETCLAW_POOL_METRICS as readonly string[]).includes(template.metric.trim());
    if (!poolMetric) context.addIssue({ code: "custom", path: ["discover"], message: "discover is only for AssetClaw pool templates." });
    if (template.query.tokenAddress !== undefined) context.addIssue({ code: "custom", path: ["query", "tokenAddress"], message: "A discover template picks its tokens; leave tokenAddress out." });
    if (template.alwaysGenerate) context.addIssue({ code: "custom", path: ["alwaysGenerate"], message: "Discovered markets count towards the daily quota." });
  }
  const windowSource = WINDOW_SOURCES.has(template.sourceId.trim().toLowerCase());
  // Year-end (and month-end) price markets: "Will Bitcoin end the year above today's price?" (Milestone 3).
  const periodPriceSource = PERIOD_PRICE_SOURCES.has(template.sourceId.trim().toLowerCase());
  if (template.window !== undefined && !windowSource
      && !(periodPriceSource && template.window !== "day" && template.targetMode === "percent_from_spot")) {
    context.addIssue({ code: "custom", path: ["window"], message: "window is for USGS, NASA FIRMS, Wikipedia, AfriFlux and Asset Chain network templates (day), and for month or year price markets (CoinGecko, ExchangeRate-API, RWA Pipe) with percent_from_spot." });
  }
  if (windowSource && template.window !== "day") {
    // A count over a week (or month, or year) that starts while staking is open can be all but settled before it closes.
    context.addIssue({ code: "custom", path: ["window"], message: "USGS, NASA FIRMS, Wikipedia, AfriFlux and Asset Chain network templates count one whole day after staking closes: window \"day\"." });
  }
  if (template.supportLine !== undefined) {
    if (template.sourceId.trim().toLowerCase() !== "official-release" || template.metric.trim() !== "market-outcome" || template.comparison !== "EQUALS"
        || template.targetValue !== 1 || template.targetMode !== undefined || template.release !== undefined || template.fixtures !== undefined
        || !template.question.includes("{{line}}") || typeof template.query.officialUrl !== "string") {
      context.addIssue({ code: "custom", path: ["supportLine"], message: "Support-line templates are validator-decided (official-release, market-outcome, EQUALS 1), name {{line}} and link query.officialUrl." });
    }
  }
  if (template.openOnLagosWeekday !== undefined && template.window !== "day" && template.supportLine === undefined) {
    context.addIssue({ code: "custom", path: ["openOnLagosWeekday"], message: "openOnLagosWeekday is for \"day\" window templates." });
  }
  if (template.stakingCutoffMinutes !== undefined && template.stakingCutoffMinutes > 0) {
    if (template.fixtures !== undefined || template.release !== undefined || DAY_SOURCES.has(template.sourceId.trim().toLowerCase()) || template.window === "day") {
      context.addIssue({ code: "custom", path: ["stakingCutoffMinutes"], message: "Match, release, weather and one-day count markets already close before what they are about starts; leave stakingCutoffMinutes out." });
    } else {
      const readDelay = template.resolveAfterMinutes - template.closeAfterMinutes;
      if (template.stakingCutoffMinutes + readDelay > WEATHER_MAX_RESOLUTION_DELAY_MINUTES) {
        context.addIssue({ code: "custom", path: ["stakingCutoffMinutes"], message: `Staking close to resolution must be at most ${WEATHER_MAX_RESOLUTION_DELAY_MINUTES} minutes, well inside the validators' 48 hours.` });
      }
      if (template.closeAtUtc === undefined && template.window === undefined
          && template.closeAfterMinutes - template.stakingCutoffMinutes < MIN_REVIEWABLE_CLOSE_MINUTES) {
        context.addIssue({ code: "custom", path: ["stakingCutoffMinutes"], message: `Staking must stay open at least ${MIN_REVIEWABLE_CLOSE_MINUTES} minutes (closeAfterMinutes minus stakingCutoffMinutes).` });
      }
    }
  }
  // A figure over the 24 hours before the reading (an average, a 24-hour volume, a median or count of trades, mints or
  // whale trades) must be counted entirely after staking closes.
  if (readsOverLastDay(template.metric) && template.fixtures === undefined && template.release === undefined
      && (template.stakingCutoffMinutes ?? 0) < 1440) {
    context.addIssue({ code: "custom", path: ["stakingCutoffMinutes"], message: "A figure over the last 24 hours is read after a whole day without staking: stakingCutoffMinutes 1440." });
  }
  // A figure over the last 7 days would need staking to close 7 days before the reading, longer than validators wait.
  if (readsOverLastWeek(template.metric)) {
    context.addIssue({ code: "custom", path: ["metric"], message: "A figure over the last 7 days cannot be counted after staking closes; use its 24-hour version." });
  }
  if (template.sourceId.trim().toLowerCase() === WEATHER_SOURCE && template.query.kind !== undefined) {
    const kind = String(template.query.kind) as OpenMeteoKind;
    if (!(OPEN_METEO_KINDS as readonly string[]).includes(kind) || OPEN_METEO_KIND_METRIC[kind] !== template.metric.trim()) {
      context.addIssue({ code: "custom", path: ["query", "kind"], message: "An Open-Meteo kind must be known and match its metric." });
    }
  }
  if (template.observeFredDay) {
    if (template.sourceId.trim().toLowerCase() !== "fred" || template.release !== undefined || template.fixtures !== undefined
        || template.closeAtUtc === undefined || template.window !== undefined || template.stakingCutoffMinutes !== 1440
        || !template.question.includes("{{observationDay}}")) {
      context.addIssue({ code: "custom", path: ["observeFredDay"], message: "observeFredDay is for FRED templates with closeAtUtc and stakingCutoffMinutes 1440 (no release, fixtures or window), and the question must name {{observationDay}}." });
    }
  }
  const isSports = template.category === "Sports";
  const isFixture = template.fixtures !== undefined;
  if (template.sourceId.trim().toLowerCase() === "imf" && (template.release?.calendar !== "official" || template.metric.trim() !== "year_value"
      || typeof template.query.indicator !== "string" || typeof template.query.country !== "string" || !template.question.includes("{{year}}"))) {
    context.addIssue({ code: "custom", path: ["query"], message: "IMF templates are official-calendar templates on metric year_value with query.indicator and query.country, and the question names {{year}}." });
  }
  if (template.release !== undefined) {
    const source = template.sourceId.trim().toLowerCase();
    const allowed = template.release.calendar === "bls" ? ["bls"] : ["fred", "imf", "official-release"];
    if (!allowed.includes(source)) {
      context.addIssue({ code: "custom", path: ["release"], message: template.release.calendar === "bls"
        ? "Release templates read the BLS source."
        : "Official-calendar release templates read the FRED source or the IMF source, or are validator-decided (official-release)." });
    }

    if (template.release.calendar === "official") {
      const close = template.release.closeBeforeMinutes ?? 10;
      const observe = template.release.observeAfterMinutes ?? 60;
      // The figure must be read, and the market resolved, inside the 24-hour validator window FRED markets get.
      if (close + observe + 15 > FRED_CHALLENGE_PERIOD_SECONDS / 60 - 60) {
        context.addIssue({ code: "custom", path: ["release", "observeAfterMinutes"], message: "The figure must be read at least an hour before the 24-hour validator window ends." });
      }
      if (source === "fred" && typeof template.query.seriesId !== "string") {
        context.addIssue({ code: "custom", path: ["query", "seriesId"], message: "Official-calendar release templates need a FRED query.seriesId." });
      }
      // Validator-decided: a YES/NO question validators answer from the publisher's release.
      if (source === "official-release" && (template.metric.trim() !== "market-outcome" || template.comparison !== "EQUALS" ||
          template.targetValue !== 1 || template.targetMode !== undefined)) {
        context.addIssue({ code: "custom", path: ["metric"], message: "Validator-decided release templates use metric market-outcome, comparison EQUALS and targetValue 1 (YES)." });
      }
    }
    if (isFixture || template.closeAtUtc !== undefined) {
      context.addIssue({ code: "custom", path: ["release"], message: "A release template takes its times from the release calendar; omit fixtures and closeAtUtc." });
    }
    if (!template.question.includes("{{period}}")) {
      context.addIssue({ code: "custom", path: ["question"], message: "A release question must include {{period}} (the month it reports on)." });
    }
  }
  const templateSource = template.sourceId.trim().toLowerCase();
  if (isSports && template.sport !== "football" &&
      !(isFixture && templateSource === "api-nba" && template.sport === "basketball") &&
      !(isFixture && templateSource === NFL_SOURCE && template.sport === "american-football") &&
      !(isFixture && templateSource === TENNIS_SOURCE && template.sport === "tennis") &&
      !(isFixture && EXTRA_SPORT_SOURCES.has(templateSource) && FIXTURE_SPORT_BY_SOURCE[templateSource] === template.sport)) {
    context.addIssue({ code: "custom", path: ["sport"], message: "Sports templates support football, NBA game templates (basketball with api-nba), NFL game templates (american-football with api-american-football) and tennis match templates (tennis with livetennisapi)." });
  }
  if (isSports && isFixture && templateSource in FIXTURE_SPORT_BY_SOURCE && FIXTURE_SPORT_BY_SOURCE[templateSource] !== template.sport) {
    context.addIssue({ code: "custom", path: ["sport"], message: "The sport must match the source: football for football-data, basketball for api-nba, american-football for api-american-football, tennis for livetennisapi." });
  }
  if (isSports && !isFixture && !template.query.date && template.dateOffsetDays === undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "Sports templates require query.date or dateOffsetDays." });
  }
  if (isSports && template.query.date && template.dateOffsetDays !== undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "Use either a fixed query.date or dateOffsetDays, not both." });
  }
  const isWeather = DAY_SOURCES.has(templateSource);
  if (!isSports && !isWeather && template.dateOffsetDays !== undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "dateOffsetDays is only valid for Sports and weather (Open-Meteo) templates." });
  }
  if (isWeather && (template.dateOffsetDays !== 1 || template.closeAtUtc !== "23:30" || !template.question.includes("{{weatherDate}}"))) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "Weather templates are about tomorrow: dateOffsetDays 1, closeAtUtc 23:30 and {{weatherDate}} in the question." });
  }
  if (templateSource === AFRIFLUX_SOURCE) {
    const metric = template.metric.trim();
    const versus = (template.query as { versusVenue?: unknown }).versusVenue;
    const single = metric === "inflow_usd" && template.targetMode === "percent_from_spot" && versus === undefined;
    const headToHead = metric === "inflow_lead" && (template.targetMode === undefined || template.targetMode === "fixed")
      && template.targetValue === 0 && template.comparison === "ABOVE" && typeof versus === "string" && versus.trim() !== ""
      && versus.trim().toLowerCase() !== String(template.query.venue ?? "").trim().toLowerCase();
    if (!AFRIFLUX_TEMPLATE_METRICS.includes(metric) || typeof template.query.venue !== "string" || template.category !== "Regional" || !(single || headToHead)) {
      context.addIssue({ code: "custom", path: ["query", "venue"], message: "An AfriFlux template is Regional and names query.venue: inflow_usd with percent_from_spot, or inflow_lead with a fixed 0, ABOVE and another app in query.versusVenue." });
    }
  }
  if (isFixture) {
    const settings = normalizeFixtureSettings(template.fixtures!, template.metric.trim(), templateSource);
    if (!isSports) {
      context.addIssue({ code: "custom", path: ["fixtures"], message: "fixtures is only valid for Sports templates." });
    }
    if (!(templateSource in FIXTURE_SPORT_BY_SOURCE)) {
      context.addIssue({ code: "custom", path: ["sourceId"], message: "Match templates must use the football-data source (football), the api-nba source (NBA), the api-american-football source (NFL) or the livetennisapi source (tennis)." });
    }
    if (templateSource === "football-data" && (template.fixtures!.competitions ?? []).length === 0) {
      context.addIssue({ code: "custom", path: ["fixtures", "competitions"], message: "Football match templates must list at least one competition." });
    }
    if ((templateSource === "api-nba" || templateSource === NFL_SOURCE || templateSource === TENNIS_SOURCE || EXTRA_SPORT_SOURCES.has(templateSource)) && template.fixtures!.competitions !== undefined) {
      context.addIssue({ code: "custom", path: ["fixtures", "competitions"], message: "NBA, NFL and tennis templates choose their games themselves; omit competitions." });
    }
    if (template.dateOffsetDays !== undefined || template.query.date !== undefined) {
      context.addIssue({ code: "custom", path: ["fixtures"], message: "Football match templates take their dates from the matches; omit dateOffsetDays and query.date." });
    }
    if (template.targetMode === "percent_from_spot" || template.closeAtUtc !== undefined) {
      context.addIssue({ code: "custom", path: ["fixtures"], message: "Football match templates cannot use percent_from_spot or closeAtUtc." });
    }
    // Formula 1 driver markets name one driver ({{homeTeam}}); every other match question names both sides.
    const singleSubject = templateSource === F1_SOURCE && template.metric.trim() !== "constructor_ahead";
    if (!template.question.includes("{{homeTeam}}") || (!singleSubject && !template.question.includes("{{awayTeam}}"))) {
      context.addIssue({ code: "custom", path: ["question"], message: "A match question must include {{homeTeam}} and {{awayTeam}}." });
    }
    if (settings.resolveMinutesAfterKickoff <= settings.observeMinutesAfterKickoff) {
      context.addIssue({ code: "custom", path: ["fixtures", "resolveMinutesAfterKickoff"], message: "The resolution time must be after the observation time." });
    }
    const maxDelay = LONG_FIXTURE_SOURCES.has(templateSource)
      ? LONG_SPORTS_MAX_RESOLUTION_DELAY_MINUTES : SPORTS_MAX_RESOLUTION_DELAY_MINUTES;
    if (settings.resolveMinutesAfterKickoff + settings.closeMinutesBeforeKickoff > maxDelay) {
      context.addIssue({
        code: "custom",
        path: ["fixtures", "resolveMinutesAfterKickoff"],
        message: `A match market from this source must resolve within ${maxDelay} minutes of closing, inside the validators' window.`,
      });
    }
  } else if (windowSource) {
    const delay = template.resolveAfterMinutes - template.closeAfterMinutes;
    if (delay < 30 || delay > WEATHER_MAX_RESOLUTION_DELAY_MINUTES) {
      context.addIssue({ code: "custom", path: ["resolveAfterMinutes"], message: `A count market over a period resolves between 30 and ${WEATHER_MAX_RESOLUTION_DELAY_MINUTES} minutes after closing (data can be published the next day).` });
    }
  } else if (DAY_SOURCES.has(templateSource)) {
    if (template.resolveAfterMinutes - template.closeAfterMinutes > WEATHER_MAX_RESOLUTION_DELAY_MINUTES ||
        template.resolveAfterMinutes - template.closeAfterMinutes < 24 * 60 + 30) {
      context.addIssue({ code: "custom", path: ["resolveAfterMinutes"], message: `A weather market resolves between 24.5 hours (after its day ends) and ${WEATHER_MAX_RESOLUTION_DELAY_MINUTES} minutes after closing.` });
    }
  } else if (template.resolveAfterMinutes > template.closeAfterMinutes &&
      template.resolveAfterMinutes - template.closeAfterMinutes > MAX_RESOLUTION_DELAY_MINUTES) {
    context.addIssue({
      code: "custom",
      path: ["resolveAfterMinutes"],
      message: `resolveAfterMinutes must be at most ${MAX_RESOLUTION_DELAY_MINUTES} minutes after closeAfterMinutes. Validators have only a 3-hour window after close, and the API recommendation is prepared at the resolution time.`,
    });
  }
  // "Higher or lower" on a change in percent (owner, 13 Dec 2026): a fixed line of 0 on a *_change_24h_pct metric, and a
  // change of exactly 0 is refunded.
  // "Who will lead at half-time?" (owner, 16 Dec 2026): a fixed 0 on ht_margin, and level at half-time is refunded.
  const changeAtZero = (template.targetMode === undefined || template.targetMode === "fixed") && template.targetValue === 0 && (/_change_24h_pct$/.test(template.metric) || ["ht_margin", "winner_margin", "winner_side"].includes(template.metric));
  if (template.refundIfUnchanged && ((!changeAtZero && (template.targetMode !== "percent_from_spot" || (template.targetOffsetPercent ?? 0) !== 0)) ||
      template.targetRounding !== undefined || (template.comparison !== "ABOVE" && template.comparison !== "BELOW"))) {
    context.addIssue({ code: "custom", path: ["refundIfUnchanged"], message: "refundIfUnchanged needs percent_from_spot with targetOffsetPercent 0 (or a fixed 0 on a *_change_24h_pct metric), no targetRounding, and ABOVE or BELOW." });
  }
  if (template.targetHalfStep && (template.sourceId.trim().toLowerCase() !== "fred" || template.release?.calendar !== "official" ||
      template.targetMode !== "percent_from_spot" || (template.targetOffsetPercent ?? 0) !== 0 || template.targetRounding === undefined ||
      template.comparison !== "ABOVE" || template.refundIfUnchanged)) {
    context.addIssue({ code: "custom", path: ["targetHalfStep"], message: "targetHalfStep is for official-calendar FRED templates: percent_from_spot with offset 0, a targetRounding, ABOVE, and no refundIfUnchanged." });
  }
  if (template.targetMode === "percent_from_spot") {
    if (template.targetOffsetPercent === undefined) {
      context.addIssue({ code: "custom", path: ["targetOffsetPercent"], message: "targetOffsetPercent is required when targetMode is percent_from_spot." });
    }
    if (template.targetValue !== undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "Omit targetValue when targetMode is percent_from_spot; it is calculated from the live value." });
    }
    if (!supportsDynamicTarget(template)) {
      context.addIssue({ code: "custom", path: ["targetMode"], message: "percent_from_spot currently supports CoinGecko templates with query.coinId, DeFiLlama price, tvl or rwa_total_tvl templates, Asset Chain network day templates, FRED templates with query.seriesId, ExchangeRate-API templates with query.base and query.quote, and Asset Chain token templates with query.tokenAddress (transfers_24h or total_supply)." });
    }
    // "Will it grow / be higher?" markets start from the exact value now: the short question may leave the long exact
    // number to the description (19 Dec 2026: "899,890,624.667549 USD" in a question).
    const startsFromNow = template.refundIfUnchanged === true && template.description.includes(TARGET_PLACEHOLDER);
    if (!template.question.includes(TARGET_PLACEHOLDER) && !startsFromNow) {
      context.addIssue({ code: "custom", path: ["question"], message: `The question must include ${TARGET_PLACEHOLDER} so it states the calculated target.` });
    }
    // The target is worked out from the live price in the query's currency, and the market is resolved from the
    // metric's currency. They must be the same, or a naira market would be compared with a dollar price.
    if (template.sourceId.trim().toLowerCase() === "coingecko") {
      const metricCurrency = metricQuoteCurrency(template.metric);
      if (metricCurrency !== null && metricCurrency !== quoteCurrencyOf(template.query)) {
        context.addIssue({ code: "custom", path: ["metric"], message: `The metric is quoted in ${metricCurrency.toUpperCase()} but query.vsCurrency is ${quoteCurrencyOf(template.query).toUpperCase()}. They must match.` });
      }
    }
  } else if (template.targetMode === "format_line") {
    const tennisGames = templateSource === TENNIS_SOURCE && template.metric.trim() === "total_games";
    const cricketLines = templateSource === CRICKET_SOURCE && ["home_runs", "total_wickets"].includes(template.metric.trim());
    if (!isFixture || !(tennisGames || cricketLines)) {
      context.addIssue({ code: "custom", path: ["targetMode"], message: "format_line is only for tennis total_games and cricket home_runs / total_wickets match templates." });
    }
    if (template.targetValue !== undefined || template.targetOffsetPercent !== undefined || template.targetRounding !== undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "Omit targetValue, targetOffsetPercent and targetRounding with format_line; each match's line comes from its format." });
    }
    if (!template.question.includes(TARGET_PLACEHOLDER)) {
      context.addIssue({ code: "custom", path: ["question"], message: `The question must include ${TARGET_PLACEHOLDER} so it states each match's line.` });
    }
  } else if (template.targetMode === "team_average") {
    const nbaPoints = templateSource === "api-nba" && ["total_points", "home_points", "away_points", "first_half_points"].includes(template.metric.trim());
    const footballGoals = templateSource === "football-data" && template.metric.trim() === "total_goals";
    const nflPoints = templateSource === NFL_SOURCE && ["total_points", "home_points", "away_points"].includes(template.metric.trim());
    if (!isFixture || !(nbaPoints || nflPoints || footballGoals)) {
      context.addIssue({ code: "custom", path: ["targetMode"], message: "team_average is only for NBA points, NFL points and football total_goals match templates." });
    }
    if (template.targetValue !== undefined || template.targetOffsetPercent !== undefined || template.targetRounding !== undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "Omit targetValue, targetOffsetPercent and targetRounding with team_average; each game's line comes from the API." });
    }
    if (!template.question.includes(TARGET_PLACEHOLDER)) {
      context.addIssue({ code: "custom", path: ["question"], message: `The question must include ${TARGET_PLACEHOLDER} so it states each game's line.` });
    }
  } else {
    if (template.targetValue === undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "targetValue is required unless targetMode is percent_from_spot or team_average." });
    }
    if (template.targetOffsetPercent !== undefined || template.targetRounding !== undefined) {
      context.addIssue({ code: "custom", path: ["targetMode"], message: "targetOffsetPercent and targetRounding are only valid with targetMode percent_from_spot." });
    }
  }
});

export type GenerationTemplate = z.infer<typeof generationTemplateSchema> & {
  query: NonNullable<MarketProposalInput["resolutionRule"]["query"]>;
};

/** Which templates can have their target worked out from a live value. */
function supportsDynamicTarget(template: { sourceId: string; metric: string; query: Record<string, unknown> }): boolean {
  const source = template.sourceId.trim().toLowerCase();
  const metric = template.metric.trim();
  if (source === "coingecko") return typeof template.query.coinId === "string";
  if (source === "defillama") {
    if (metric === "price") return typeof template.query.chain === "string" && typeof template.query.tokenAddress === "string";
    if (metric === "tvl") return typeof template.query.protocol === "string";
    if (metric === "pool_apy") return typeof template.query.poolId === "string";
    return metric === "rwa_total_tvl";
  }
  // The line is read with the same unit transformation as the result (owner, 28 Dec 2026), so units are allowed.
  if (source === "fred") return typeof template.query.seriesId === "string";
  // IMF outlook markets: the line is the IMF's current figure for the year the outlook entry is about.
  if (source === "imf") return metric === "year_value" && typeof template.query.indicator === "string" && typeof template.query.country === "string";
  if (source === "exchangerate") return typeof template.query.base === "string" && typeof template.query.quote === "string";
  // RWA > African stocks (27 Dec 2026): the line is the latest NGX close (NGN Market) or the exchange's latest
  // index level or share price (Mansa) when the market opens.
  if (source === NGN_MARKET_SOURCE) return metric === "close" && typeof template.query.stockIndex === "string";
  if (source === MANSA_SOURCE) {
    return metric === "value" && typeof template.query.exchangeCode === "string"
      && (typeof template.query.indexName === "string" || typeof template.query.ticker === "string");
  }
  // Open-Meteo kinds: the line is the place's recent average. Count markets: the line is the previous period's count.
  if (source === WEATHER_SOURCE) return typeof template.query.kind === "string";
  if (source === AFRIFLUX_SOURCE) return typeof template.query.venue === "string" && metric === "inflow_usd";
  // AssetClaw's Asset Chain Pulse: the line is the Pulse when the market opens.
  if (source === "assetclaw" && metric === "chain_pulse") return true;
  if (source === "usgs" || source === "nasa-firms") return metric === "count";
  // Asset Chain network day markets: the line comes from the 7 days before (average transactions and value locked,
  // median DEX volume).
  if (source === ASSET_CHAIN_NETWORK_SOURCE) return isAssetChainNetworkMetric(metric);
  if (source === "wikipedia") return metric === "views" && typeof template.query.article === "string";
  // CoinMarketCap crypto market figures (owner, 28 Dec 2026): the line is the figure when the market opens.
  if (source === CMC_MARKET_SOURCE) return isCmcMarketMetric(metric) && CMC_MARKET_LINE_METRICS.includes(metric);
  if (source === "coinmarketcap-rwa") {
    if (metric === "market_cap") return typeof template.query.cmcSlug === "string";
    if (metric === "category_market_cap") return typeof template.query.cmcCategory === "string";
    return typeof template.query.rwaSlug === "string" && (CMC_RWA_METRICS as readonly string[]).includes(metric);
  }
  // BLS release markets: the target is the newest published figure for the same measure.
  if (source === "bls") {
    return typeof template.query.seriesId === "string" && (BLS_MEASURES as readonly string[]).includes(String(template.query.blsMeasure));
  }
  // RWA Pipe: the yield and total value are set from the live value; the 24-hour change uses a fixed target (above 0 = growth).
  if (source === "rwapipe") return typeof template.query.fundSymbol === "string" && (metric === "apy" || metric === "total_tvl");
  if (source === "assetchain") {
    if ((ASSET_CHAIN_POOL_METRICS as readonly string[]).includes(metric)) {
      return typeof template.query.tokenAddress === "string" && typeof template.query.poolAddress === "string" &&
        typeof template.query.quoteCoinId === "string";
    }
    return typeof template.query.tokenAddress === "string" && (metric === "transfers_24h" || metric === "total_supply");
  }
  return false;
}

/**
 * A CoinGecko 24-hour average-price market that asks whether the average beats the one over the 24 hours before the
 * market opened (offset 0, unchanged is refunded). Pure.
 */
export function isAverageVersusLastDayTemplate(template: Pick<GenerationTemplate, "sourceId" | "metric" | "targetMode" | "targetOffsetPercent" | "refundIfUnchanged">): boolean {
  return template.sourceId.trim().toLowerCase() === "coingecko" && /^market_data\.average_price_24h\./.test(template.metric.trim())
    && template.targetMode === "percent_from_spot" && (template.targetOffsetPercent ?? 0) === 0 && template.refundIfUnchanged === true;
}

/** The coin's average price over the 24 hours to `nowMs` (CoinGecko's hourly prices), for the line of such a market. */
export async function lastDayAveragePrice(coinId: string, currency: string, nowMs: number): Promise<number> {
  const reading = await coingeckoHistoricalPrice(coinId, currency, new Date(nowMs - 60_000).toISOString(), { averageWindowMs: 24 * 60 * 60_000 });
  const value = (reading.data as { market_data?: { average_price_24h?: Record<string, number> } }).market_data?.average_price_24h?.[currency.toLowerCase()];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("CoinGecko gave no 24-hour average.");
  return value;
}

function isDynamicTemplate(template: Pick<GenerationTemplate, "targetMode">): boolean {
  return template.targetMode === "percent_from_spot";
}

/** AssetClaw pool markets (median price, volume, trades): the pool is pinned when the market is created. */
function isAssetClawMedianTemplate(template: Pick<GenerationTemplate, "sourceId" | "metric">): boolean {
  return template.sourceId.trim().toLowerCase() === "assetclaw" && (ASSETCLAW_POOL_METRICS as readonly string[]).includes(template.metric.trim());
}

/** The metrics of the three AssetClaw Genesis markets, which share the blue Genesis card. */
const GENESIS_CARD_METRICS = ["nft_mints_7d", "nft_mints_24h", "chain_pulse", "whale_trades_24h"] as const;

/** Every AssetClaw template: pool markets, NFT sales markets and discovered tokens. */
function isAssetClawTemplate(template: Pick<GenerationTemplate, "sourceId">): boolean {
  return template.sourceId.trim().toLowerCase() === "assetclaw";
}

/** Templates tried on every generator run, whatever category's turn it is: AssetClaw's always-open daily markets. */
export function isEveryRunTemplate(template: Pick<GenerationTemplate, "sourceId" | "alwaysGenerate" | "discover">): boolean {
  return isAssetClawTemplate(template) && template.alwaysGenerate === true && !template.discover;
}

/** Every AssetClaw template on a token (pool or NFT): the thin-pool guard checks pool templates before each market. */
const SAMPLE_DISCOVERY_TOKEN = `0x${"2".repeat(40)}`;

/** Pure: a discover template's text for one token. */
function fillSymbol(text: string, symbol: string): string {
  return text.replace(/\{\{symbol\}\}/g, symbol);
}

/**
 * Pure: the concrete templates a discover template makes from AssetClaw's token list (deepest pools first): verified
 * tokens with a safe profile that pass the thin-pool guard, have a symbol, and have no template of their own.
 */
export function expandDiscoveryTemplate(
  template: GenerationTemplate,
  tokens: readonly AssetClawToken[],
  covered: ReadonlySet<string>,
  minimumUsd: number,
): GenerationTemplate[] {
  if (!template.discover) return [template];
  const picked = [...tokens]
    .filter((token) => token.verified && token.symbol && /^[A-Za-z0-9.$-]{1,20}$/.test(token.symbol))
    .filter((token) => token.safetyLevel === "high" || token.safetyLevel === "medium")
    .filter((token) => !covered.has(token.address.toLowerCase()))
    .filter((token) => assetClawTokenEligible(token, minimumUsd).ok)
    .sort((a, b) => (b.liquidity_usd ?? 0) - (a.liquidity_usd ?? 0))
    .slice(0, template.discover.count);
  return picked.map((token) => {
    const { discover: _discover, ...rest } = template;
    const symbol = token.symbol as string;
    return {
      ...rest,
      id: `${template.id}:${token.address.toLowerCase()}`.slice(0, 100),
      question: fillSymbol(template.question, symbol),
      description: fillSymbol(template.description, symbol),
      query: { ...template.query, tokenAddress: token.address.toLowerCase(), tokenSymbol: symbol } as GenerationTemplate["query"],
    };
  });
}

let discoveryCache: { at: number; tokens: AssetClawToken[] } | null = null;

/** Replaces discover templates with one template per discovered token. On a failed read they are left out this run. */
async function withDiscoveredTokens(templates: GenerationTemplate[]): Promise<GenerationTemplate[]> {
  if (!templates.some((template) => template.discover)) return templates;
  try {
    if (!discoveryCache || Date.now() - discoveryCache.at > 15 * 60_000) {
      discoveryCache = { at: Date.now(), tokens: await fetchAssetClawTokenList(200) };
    }
  } catch (error) {
    console.log("AssetClaw token list unavailable; no discovered-token markets this run:", error instanceof Error ? error.message : "Unknown error");
    return templates.filter((template) => !template.discover);
  }
  const covered = new Set(templates.filter((template) => !template.discover && template.sourceId.trim().toLowerCase() === "assetclaw")
    .map((template) => String(template.query.tokenAddress ?? "").toLowerCase()).filter(Boolean));
  const minimum = minLiquidityUsd();
  return templates.flatMap((template) => expandDiscoveryTemplate(template, discoveryCache!.tokens, covered, minimum));
}

/**
 * Templates identified by their definition rather than their exact wording and times, so the generator's half-hourly
 * runs make one market per template until it closes: price-relative templates, and AssetClaw median-price templates
 * (whose question is fixed but whose pinned pool and close time change from run to run).
 */
function hasTemplateIdentity(template: GenerationTemplate): boolean {
  // Every AssetClaw template (pool markets and NFT sales markets): one market per template until it closes.
  // Count markets over a period too: a week's market stays the only one until it closes.
  return isDynamicTemplate(template) || isAssetClawMedianTemplate(template) || template.sourceId.trim().toLowerCase() === "assetclaw"
    || template.window !== undefined;
}

type ResolvedTarget = { value: number; question: string; description: string };
/** observationAt defaults to the closing time; match markets read the result after the match instead. */
type MarketTimes = { closesAt: number; resolvesAt: number; observationAt?: number };

/**
 * When does a market generated now close and resolve? Without closeAtUtc the times are relative to now.
 * With closeAtUtc the market closes at that clock time today (UTC), or on day N for a closeAfterMinutes of N days
 * or more, and returns null when fewer than
 * MIN_OPEN_MINUTES remain, so a late run skips the day instead of opening a very short market.
 */
export function resolveMarketTimes(
  schedule: { closeAfterMinutes: number; resolveAfterMinutes: number; closeAtUtc?: string },
  now: number,
): MarketTimes | null {
  if (!schedule.closeAtUtc) {
    return {
      closesAt: now + schedule.closeAfterMinutes * 60_000,
      resolvesAt: now + schedule.resolveAfterMinutes * 60_000,
    };
  }
  const [hours, minutes] = schedule.closeAtUtc.split(":").map(Number);
  const today = new Date(now);
  // A market that runs longer than a day (e.g. a weekly currency range) closes at that clock time on its last day.
  const extraDays = Math.floor(schedule.closeAfterMinutes / 1440);
  const closesAt = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + extraDays, hours, minutes);
  if (closesAt - now < MIN_OPEN_MINUTES * 60_000) return null;
  return { closesAt, resolvesAt: closesAt + (schedule.resolveAfterMinutes - schedule.closeAfterMinutes) * 60_000 };
}

/** Mainnet audit: staking stops this long before the value is read, so late stakers cannot see the answer. */
export const MAINNET_STAKING_CUTOFF_MINUTES = 60;

/**
 * On mainnet, a scheduled market reads its value at the scheduled time but stops taking stakes
 * MAINNET_STAKING_CUTOFF_MINUTES earlier. Match markets already close before kickoff and are
 * unchanged, and so is testnet.
 */
export function withStakingCutoff(
  times: MarketTimes,
  network: string = NETWORK.name,
  cutoffMinutes: number = MAINNET_STAKING_CUTOFF_MINUTES,
  templateCutoffMinutes = 0,
): MarketTimes {
  if (times.observationAt !== undefined) return times;
  // Every network (19 Dec 2026): a template's own cutoff, so the value is read well after the last stake. Mainnet keeps
  // at least its hour.
  const cutoff = Math.max(network === "mainnet" ? cutoffMinutes : 0, templateCutoffMinutes);
  if (cutoff <= 0) return times;
  return { ...times, observationAt: times.closesAt, closesAt: times.closesAt - cutoff * 60_000 };
}

/** A match market closes just before kickoff, reads the result once the match is over, and resolves shortly after. */
export function resolveFixtureTimes(kickoffMs: number, settings: FixtureSettings): MarketTimes {
  return {
    closesAt: kickoffMs - settings.closeMinutesBeforeKickoff * 60_000,
    observationAt: kickoffMs + settings.observeMinutesAfterKickoff * 60_000,
    resolvesAt: kickoffMs + settings.resolveMinutesAfterKickoff * 60_000,
  };
}

function dynamicKeyFor(template: GenerationTemplate): string {
  return [template.id, template.comparison, template.targetOffsetPercent, template.targetRounding ?? "auto"].join("|");
}

function utcDateOffset(baseTime: number, offsetDays: number): string {
  const base = new Date(baseTime);
  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + offsetDays))
    .toISOString()
    .slice(0, 10);
}

/**
 * Pure: the period of a window market opened on `now` (UTC days): tomorrow ("day"), or from today to the month's end
 * or 31 December (month-end and year-end price markets, which read only the last day's value).
 */
export function windowPeriod(window: "day" | "month" | "year", now: number): { startDate: string; endDate: string } {
  const today = new Date(now).toISOString().slice(0, 10);
  if (window === "day") {
    const tomorrow = addDays(today, 1);
    return { startDate: tomorrow, endDate: tomorrow };
  }
  const date = new Date(now);
  const endDate = window === "month" ? new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).toISOString().slice(0, 10)
    : `${date.getUTCFullYear()}-12-31`;
  return { startDate: today, endDate };
}

/**
 * Pure: a one-day count market's line from its recent daily average, as a whole number with 3 significant figures at
 * most. "At least" lines are never below 1 (at least none would always be YES); "more than" lines may be 0.
 */
export function dailyCountLine(average: number, comparison: string): number {
  if (!Number.isFinite(average) || average < 0) return comparison === "AT_LEAST" ? 1 : 0;
  const whole = Math.round(average);
  const step = whole >= 1000 ? 10 ** (Math.floor(Math.log10(whole)) - 2) : 1;
  const line = Math.round(whole / step) * step;
  return comparison === "AT_LEAST" ? Math.max(1, line) : line;
}

/**
 * Pure: the 7 whole days that a one-day count market's line averages: up to yesterday, since the market opens the day
 * before its day and today is not over yet.
 */
export function lineWeekBefore(day: string): { startDate: string; endDate: string } {
  return { startDate: addDays(day, -8), endDate: addDays(day, -2) };
}

/**
 * A one-day count market stops taking stakes at 23:30 UTC the night before its day, and resolves
 * (resolveAfterMinutes - closeAfterMinutes) minutes later, once the day is over and its data is published.
 */
export function dayWindowTimes(template: { closeAfterMinutes: number; resolveAfterMinutes: number }, day: string, now: number): MarketTimes | null {
  const closesAt = Date.parse(`${day}T00:00:00Z`) - 30 * 60_000;
  if (!Number.isFinite(closesAt) || closesAt - now < MIN_OPEN_MINUTES * 60_000) return null;
  return { closesAt, resolvesAt: closesAt + (template.resolveAfterMinutes - template.closeAfterMinutes) * 60_000 };
}

/** Pure: a short UTC date for questions, e.g. "Sat 20 Dec". */
export function shortUtcDay(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  return `${date.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" })} ${date.getUTCDate()} ${date.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}`;
}

/** Pure: a short UTC time for questions, e.g. "20 Dec, 06:00 UTC". */
export function shortUtcTime(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${date.getUTCDate()} ${date.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}, ${hh}:${mm} UTC`;
}

/** Fills {{readAt}} (when the value is read) and {{stakingClosesAt}} in a question or description. */
export function applyTimesToText(text: string, times: MarketTimes): string {
  return text.replaceAll("{{readAt}}", shortUtcTime(times.observationAt ?? times.closesAt))
    .replaceAll("{{stakingClosesAt}}", shortUtcTime(times.closesAt));
}

/**
 * Pure: the day an observeFredDay market is about (the UTC date staking closes, before US trading opens), as FRED's date
 * and as words for the question, and whether a market may open for it: Monday to Thursday only, so FRED files the figure
 * on the next business day. A Friday figure would not appear until Monday, past the validators' window.
 */
export function fredObservationDay(times: MarketTimes): { date: string; label: string; opens: boolean } {
  const at = new Date(times.closesAt);
  const date = at.toISOString().slice(0, 10);
  const label = at.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
  const weekday = at.getUTCDay();
  return { date, label, opens: weekday >= 1 && weekday <= 4 };
}

/** Pure: an observeFredDay template with its day filled in: FRED is asked for that one date, and the text names it. */
export function withFredObservationDay<T extends { query: object }>(template: T, target: ResolvedTarget, times: MarketTimes): { template: T; target: ResolvedTarget } {
  const day = fredObservationDay(times);
  const fill = (text: string) => text.replaceAll("{{observationDay}}", day.label);
  return {
    template: { ...template, query: { ...template.query, start: day.date, end: day.date } } as T,
    target: { ...target, question: fill(target.question), description: fill(target.description) },
  };
}

/** Pure: the period just before, of the same length (the line of a "more than last time" market). */
export function previousPeriod(period: { startDate: string; endDate: string }): { startDate: string; endDate: string } {
  const days = Math.round((Date.parse(period.endDate) - Date.parse(period.startDate)) / 86_400_000) + 1;
  return { startDate: addDays(period.startDate, -days), endDate: addDays(period.startDate, -1) };
}

/** A window market closes at 23:30 UTC on the last day of its period. */
export function windowMarketTimes(template: { closeAfterMinutes: number; resolveAfterMinutes: number }, endDate: string, now: number): MarketTimes | null {
  const closesAt = Date.parse(`${endDate}T23:30:00Z`);
  if (!Number.isFinite(closesAt) || closesAt - now < MIN_OPEN_MINUTES * 60_000) return null;
  return { closesAt, resolvesAt: closesAt + (template.resolveAfterMinutes - template.closeAfterMinutes) * 60_000 };
}

function resolveTemplate(template: z.infer<typeof generationTemplateSchema>, now: number): GenerationTemplate {
  const query = { ...template.query };
  if (template.category === "Sports" && template.dateOffsetDays !== undefined) {
    const fixtureDate = utcDateOffset(now, template.dateOffsetDays);
    query.date = fixtureDate;
    if (template.sourceId.trim().toLowerCase() === "api-football") {
      const date = new Date(`${fixtureDate}T00:00:00.000Z`);
      query.season = date.getUTCMonth() >= 7 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
    }
  }
  let windowDay = "";
  if (template.window !== undefined) {
    const period = windowPeriod(template.window, now);
    Object.assign(query, period);
    if (template.window === "day") windowDay = shortUtcDay(period.startDate);
  }
  let weatherDate = "";
  if (DAY_SOURCES.has(template.sourceId.trim().toLowerCase()) && template.dateOffsetDays !== undefined) {
    const day = utcDateOffset(now, template.dateOffsetDays);
    query.startDate = day;
    query.endDate = day;
    weatherDate = new Date(`${day}T00:00:00.000Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  }
  const fixtureDate = template.category === "Sports" ? String(query.date ?? "") : "";
  return {
    ...template,
    question: template.question.replaceAll("{{fixtureDate}}", fixtureDate).replaceAll("{{weatherDate}}", weatherDate).replaceAll("{{day}}", windowDay),
    description: template.description.replaceAll("{{fixtureDate}}", fixtureDate).replaceAll("{{weatherDate}}", weatherDate).replaceAll("{{day}}", windowDay),
    query: query as GenerationTemplate["query"],
  };
}

function buildProposalInput(template: GenerationTemplate, times: MarketTimes, target: ResolvedTarget) {
  return {
    question: applyTimesToText(target.question, times),
    description: applyTimesToText(target.description, times),
    category: template.category,
    ...(template.sport ? { sport: template.sport } : {}),
    closesAt: new Date(times.closesAt).toISOString(),
    resolvesAt: new Date(times.resolvesAt).toISOString(),
    resolutionRule: {
      sourceId: template.sourceId,
      metric: template.metric,
      comparison: template.comparison,
      targetValue: target.value,
      ...(template.currency ? { currency: template.currency } : {}),
      observationTime: new Date(times.observationAt ?? times.closesAt).toISOString(),
      description: `Resolve using the configured ${template.sourceId} source and the ${template.metric} metric at the specified observation time.`,
      query: template.query,
      ...(template.refundIfUnchanged ? { refundIfUnchanged: true } : {}),
    },
  };
}

/** The year an IMF outlook entry is about: the year of its observationDate (1 January of that year). */
export function imfYearOf(entry: Pick<OfficialRelease, "observationDate">): number {
  return Number(entry.observationDate.slice(0, 4));
}

/** A made-up match, used only to check that a football template builds a valid market. */
const SAMPLE_MATCH: Pick<FootballMatch, "home" | "away" | "competitionName" | "kickoff"> = {
  home: { name: "Home FC", fullName: "Home FC", crest: null },
  away: { name: "Away FC", fullName: "Away FC", crest: null },
  competitionName: "Premier League",
  kickoff: "2026-01-01T15:00:00.000Z",
};

/**
 * Economics and Regional are capped at 40 curated templates each. Digital Assets and RWA have higher caps to support their curated pools.
 * Every CoinGecko coin, and every CoinMarketCap RWA asset, still shares one request per run.
 */
// Digital Assets and Economics include the mainnet weekly range ladders (five price levels per asset).
// RWA has no cap of its own (owner, 26 Dec 2026: RWA is the main business and keeps growing: Nigerian stocks,
// commodities, Wealth); only the whole list's limit below applies to it.
// Economics 120 (80 until 28 Dec 2026, raised for the fuller free set on every Economics tab).
const MAX_TEMPLATES_PER_CATEGORY: Record<string, number> = { "Digital Assets": 100, RWA: Number.POSITIVE_INFINITY, Economics: 120, Regional: 120, Sports: 60 };

/**
 * Sources switched off until the owner pays for them. Empty since 16 Dec 2026: tennis runs on the Live Tennis API free
 * plan on testnet and mainnet (owner).
 */
export const PAID_LATER_SOURCES: readonly string[] = [];

/** Sources listed in MARKET_GENERATION_SKIP_SOURCES ("api-nba, rwapipe"), lower-case. */
export function skippedSources(value: string | undefined): Set<string> {
  return new Set((value ?? "").split(",").map((item) => item.trim().toLowerCase()).filter((item) => /^[a-z0-9-]{2,40}$/.test(item)));
}

/** A typical NBA points line, used only to check a team_average template's wording. */
const SAMPLE_POINTS_LINE = 224.5;

/**
 * Each team's average points per game this season, looked up once per team per run (one request each), so a team
 * playing several games in the look-ahead window costs a single lookup. Null when the API has no usable number.
 */
async function nbaPointsPerGame(teamId: number, season: number, cache: Map<string, Promise<number | null>>): Promise<number | null> {
  const key = `${season}:${teamId}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = nbaTeamSeasonStats(teamId, season)
      .then((response) => parseTeamPointsPerGame(response.data))
      .catch((error) => {
        console.error(`Could not read NBA team ${teamId} season stats:`, error instanceof Error ? error.message : "Unknown error");
        return null;
      });
    cache.set(key, pending);
  }
  return pending;
}

/** Parse the secret as untrusted configuration before any database writes occur. */
export function parseGenerationTemplates(raw: string): GenerationTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MARKET_GENERATION_TEMPLATES_JSON must contain valid JSON.");
  }
  // At most 1000 templates (400 until 26 Dec 2026, raised so an uncapped RWA can grow): a guard against a runaway list.
  const result = z.array(generationTemplateSchema).max(1000).safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid market generation template at ${issue.path.join(".") || "root"}: ${issue.message}`);
  }
  const ids = new Set<string>();
  const categoryCounts = new Map<string, number>();
  const now = Date.now();
  const templates = result.data.map((template) => resolveTemplate(template, now));
  for (const template of templates) {
    selectProvidersForMarket({ category: template.category, sourceId: template.sourceId });
    const count = (categoryCounts.get(template.category) ?? 0) + 1;
    categoryCounts.set(template.category, count);
    const limit = MAX_TEMPLATES_PER_CATEGORY[template.category] ?? 20;
    if (count > limit) throw new Error(`A maximum of ${limit} templates is allowed for ${template.category} per rotation.`);
    if (ids.has(template.id)) throw new Error(`Duplicate market generation template ID: ${template.id}`);
    ids.add(template.id);
    // Dynamic templates are validated with a placeholder target; the real number is set at generation time.
    const validationTarget: ResolvedTarget = template.fixtures
      ? template.targetMode === "team_average" || template.targetMode === "format_line"
        ? {
            value: SAMPLE_POINTS_LINE,
            question: applyTargetToText(fillMatchText(template.question, SAMPLE_MATCH), SAMPLE_POINTS_LINE),
            description: applyTargetToText(fillMatchText(template.description, SAMPLE_MATCH), SAMPLE_POINTS_LINE),
          }
        : {
            value: template.targetValue ?? 0,
            question: fillMatchText(template.question, SAMPLE_MATCH),
            description: fillMatchText(template.description, SAMPLE_MATCH),
          }
      : isDynamicTemplate(template)
        ? { value: 1, question: applyTargetToText(template.question, 1), description: applyTargetToText(template.description, 1) }
        : template.supportLine
          ? { value: template.targetValue ?? 0, question: template.question.replaceAll("{{line}}", lineText(100)), description: template.description.replaceAll("{{line}}", lineText(100)) }
          : { value: template.targetValue ?? 0, question: template.question, description: template.description };
    // Validation always uses relative times, so it passes at any hour of the day.
    const validationTimes: MarketTimes = template.fixtures
      ? resolveFixtureTimes(now + 24 * 3_600_000, normalizeFixtureSettings(template.fixtures, template.metric.trim(), template.sourceId))
      : {
          closesAt: now + template.closeAfterMinutes * 60_000,
          resolvesAt: now + template.resolveAfterMinutes * 60_000,
        };
    const validationTemplate: GenerationTemplate = template.observeFredDay
      ? { ...template, query: { ...template.query, start: "2026-01-01", end: "2026-01-01" } as GenerationTemplate["query"] }
      : template.sourceId.trim().toLowerCase() === "imf"
      ? {
        ...template, question: template.question.replaceAll("{{year}}", "2027"), description: template.description.replaceAll("{{year}}", "2027"),
        query: { ...template.query, year: 2027 } as GenerationTemplate["query"],
      }
      : template.release?.calendar === "official" && template.sourceId.trim().toLowerCase() === "fred"
      ? { ...template, query: { ...template.query, start: "2026-01-01", end: "2026-01-01" } as GenerationTemplate["query"] }
      : template.release
      ? { ...template, query: { ...template.query, periodYear: 2026, periodMonth: 1 } as GenerationTemplate["query"] }
      : template.fixtures
      ? { ...template, query: {
          ...template.query, matchId: 1, homeTeam: "Home FC", awayTeam: "Away FC",
          // Sports added 16 Dec 2026 keep their provider's own IDs; validate with sample ones.
          ...(template.sourceId.trim().toLowerCase() === CRICKET_SOURCE ? { externalId: "00000000-0000-4000-8000-000000000001" } : {}),
          ...(template.sourceId.trim().toLowerCase() === F1_SOURCE
            ? { season: 2027, round: 1, driverId: "driver", constructorId: "team_a", versusConstructorId: "team_b" } : {}),
        } as GenerationTemplate["query"] }
      // AssetClaw median-price templates get their pool when each market opens; validate with a sample pool.
      : isAssetClawMedianTemplate(template)
      ? {
          ...template,
          ...(template.discover ? { question: fillSymbol(template.question, "TOKEN"), description: fillSymbol(template.description, "TOKEN") } : {}),
          query: {
            ...template.query, poolAddress: `0x${"1".repeat(40)}`,
            ...(template.discover ? { tokenAddress: SAMPLE_DISCOVERY_TOKEN, tokenSymbol: "TOKEN" } : {}),
          } as GenerationTemplate["query"],
        }
      : template;
    const proposal = marketProposalSchema.safeParse(buildProposalInput(validationTemplate, validationTimes, template.discover
      ? { ...validationTarget, question: fillSymbol(validationTarget.question, "TOKEN"), description: fillSymbol(validationTarget.description, "TOKEN") }
      : template.observeFredDay
        ? {
          ...validationTarget,
          question: validationTarget.question.replaceAll("{{observationDay}}", "Tue 5 Jan"),
          description: validationTarget.description.replaceAll("{{observationDay}}", "Tue 5 Jan"),
        }
        : validationTarget));
    if (!proposal.success) {
      const issue = proposal.error.issues[0];
      throw new Error(`Invalid template "${template.id}" at ${issue.path.join(".")}: ${issue.message}`);
    }
  }
  if (templates.length === 0) {
    throw new Error("MARKET_GENERATION_TEMPLATES_JSON must contain at least one template for an enabled provider.");
  }
  return templates;
}

function readTemplates(): GenerationTemplate[] {
  const raw = process.env.MARKET_GENERATION_TEMPLATES_JSON?.trim();
  if (!raw) throw new Error("MARKET_GENERATION_TEMPLATES_JSON is required; no candidates were generated.");
  return parseGenerationTemplates(raw);
}

/**
 * Every NBA game starting between now and the look-ahead, read one UTC date at a time (one API-Sports
 * request per date, normally 2 or 3). Returns null when no date could be read.
 */
async function loadNbaGames(now: number, lookaheadHours: number): Promise<NbaGame[] | null> {
  const dates: string[] = [];
  for (let day = utcDayKey(now); day <= utcDayKey(now + lookaheadHours * 3_600_000);
    day = utcDayKey(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000)) {
    dates.push(day);
  }
  const games = new Map<number, NbaGame>();
  let failures = 0;
  for (const date of dates) {
    try {
      const response = await nbaGamesOnDate(date);
      for (const item of response.data.response ?? []) {
        const game = parseNbaGame(item);
        if (game) games.set(game.id, game);
      }
    } catch (error) {
      failures++;
      console.error(`Could not read NBA games for ${date}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return failures === dates.length ? null : [...games.values()];
}

/**
 * Every NFL game over the look-ahead: one API-Sports request per date (normally 2 or 3), like NBA. The free plan
 * refuses whole-season requests for the current season but answers by date (owner, 16 Dec 2026). Null when no
 * date could be read.
 */
async function loadNflGames(now: number, lookaheadHours: number): Promise<NflGame[] | null> {
  const dates: string[] = [];
  for (let day = utcDayKey(now); day <= utcDayKey(now + lookaheadHours * 3_600_000);
    day = utcDayKey(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000)) {
    dates.push(day);
  }
  const games = new Map<number, NflGame>();
  let failures = 0;
  for (const date of dates) {
    try {
      const response = await nflGamesOnDate(date);
      for (const item of response.data.response ?? []) {
        const game = parseNflGame(item);
        if (game) games.set(game.id, game);
      }
    } catch (error) {
      failures++;
      console.error(`Could not read NFL games for ${date}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return failures === dates.length ? null : [...games.values()];
}

/** The UTC dates a look-ahead covers, today first. */
function lookaheadDates(now: number, lookaheadHours: number): string[] {
  const dates: string[] = [];
  for (let day = utcDayKey(now); day <= utcDayKey(now + lookaheadHours * 3_600_000);
    day = utcDayKey(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000)) {
    dates.push(day);
  }
  return dates;
}

/** UFC fights over the look-ahead (one request per date); each card keeps only its three biggest fights. */
async function loadMmaFights(now: number, lookaheadHours: number): Promise<ExtraFixture[] | null> {
  const fights = new Map<number, ExtraFixture>();
  const dates = lookaheadDates(now, lookaheadHours);
  let failures = 0;
  for (const date of dates) {
    try {
      for (const item of (await mmaFightsOnDate(date)).data.response ?? []) {
        const fight = parseMmaFight(item);
        if (fight) fights.set(fight.id, fight);
      }
    } catch (error) {
      failures++;
      console.error(`Could not read UFC fights for ${date}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  if (failures === dates.length) return null;
  const byCard = new Map<string, ExtraFixture[]>();
  for (const fight of fights.values()) byCard.set(fight.competitionName, [...(byCard.get(fight.competitionName) ?? []), fight]);
  return [...byCard.values()].flatMap((card) => card.sort((a, b) => b.priority - a.priority).slice(0, 3));
}

/** Rugby games in the big competitions over the look-ahead (one request per date). */
async function loadRugbyGames(now: number, lookaheadHours: number): Promise<ExtraFixture[] | null> {
  const games = new Map<number, ExtraFixture>();
  const dates = lookaheadDates(now, lookaheadHours);
  let failures = 0;
  for (const date of dates) {
    try {
      for (const item of (await rugbyGamesOnDate(date)).data.response ?? []) {
        const game = parseRugbyGame(item);
        if (game) games.set(game.id, game);
      }
    } catch (error) {
      failures++;
      console.error(`Could not read rugby games for ${date}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return failures === dates.length ? null : [...games.values()];
}

/**
 * Highlightly soccer (owner, 22 Dec 2026): Europa League, Conference League, FA Cup (big clubs only), NPFL and CAF
 * Champions League over the look-ahead: each competition's league id once per process, then one request per
 * competition per date. A competition Highlightly does not list is skipped and logged.
 */
async function loadHighlightlySoccer(now: number, lookaheadHours: number): Promise<ExtraFixture[] | null> {
  const fixtures = new Map<number, ExtraFixture>();
  const dates = lookaheadDates(now, lookaheadHours);
  let reads = 0, failures = 0;
  for (const competition of HIGHLIGHTLY_SOCCER_COMPETITIONS) {
    let leagueId: number | null;
    try {
      leagueId = await soccerLeagueId(competition);
    } catch (error) {
      failures++;
      console.error(`Could not look up the Highlightly league for ${competition.key}:`, error instanceof Error ? error.message : "Unknown error");
      continue;
    }
    if (leagueId === null) {
      console.warn(`Highlightly lists no league for ${competition.key} (looked for ${competition.names.join(" / ")}); it gets no markets.`);
      continue;
    }
    for (const date of dates) {
      reads++;
      try {
        const answer = (await soccerMatchesOn(leagueId, date)).data;
        const parsed = parseSoccerMatches(answer, competition);
        console.log(`Highlightly ${competition.key} (league ${leagueId}) ${date}: ${describeListing(answer)}; ${parsed.length} kept.`);
        for (const fixture of parsed) fixtures.set(fixture.id, fixture);
      } catch (error) {
        failures++;
        console.error(`Could not read Highlightly ${competition.key} matches for ${date}:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
  }
  return reads > 0 && failures >= reads ? null : [...fixtures.values()];
}

/** NHL or college basketball games over the look-ahead from Highlightly (one request per date). */
async function loadHighlightlyGames(now: number, lookaheadHours: number, college: boolean): Promise<ExtraFixture[] | null> {
  const games = new Map<number, ExtraFixture>();
  const dates = lookaheadDates(now, lookaheadHours);
  let failures = 0;
  for (const date of dates) {
    try {
      const answer = (college ? await ncaabGamesOn(date) : await nhlGamesOn(date)).data;
      const parsed = college ? parseNcaabGames(answer) : parseNhlGames(answer);
      console.log(`Highlightly ${college ? "college basketball" : "NHL"} ${date}: ${describeListing(answer)}; ${parsed.length} kept.`);
      for (const game of parsed) games.set(game.id, game);
    } catch (error) {
      failures++;
      console.error(`Could not read ${college ? "college basketball" : "NHL"} games for ${date}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return failures === dates.length ? null : [...games.values()];
}

/** T20 matches of the featured cricket series: the series list, then each featured series' schedule (at most four). */
async function loadCricketMatches(): Promise<ExtraFixture[] | null> {
  try {
    const series = featuredCricketSeries((await cricketSeriesList(0)).data).sort((a, b) => b.priority - a.priority).slice(0, 4);
    const matches = new Map<number, ExtraFixture>();
    for (const entry of series) {
      try {
        for (const item of (await cricketSeriesInfo(entry.id)).data.data?.matchList ?? []) {
          const match = parseCricketMatch(item, entry);
          if (match) matches.set(match.id, match);
        }
      } catch (error) {
        console.error(`Could not read the cricket series ${entry.name}:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
    return [...matches.values()];
  } catch (error) {
    console.error("Could not read the cricket series list:", error instanceof Error ? error.message : "Unknown error");
    return null;
  }
}

type F1Weekend = { race: F1Race; drivers: F1Driver[]; constructors: F1Constructor[] };

/**
 * Formula 1 races over the look-ahead with the championship order they are chosen from. Before a season's first
 * race its standings are empty, so the previous season's final order is used.
 */
async function loadF1Weekends(now: number, lookaheadHours: number): Promise<F1Weekend[] | null> {
  try {
    const latest = now + lookaheadHours * 3_600_000;
    const years = [...new Set([new Date(now).getUTCFullYear(), new Date(latest).getUTCFullYear()])];
    const races: F1Race[] = [];
    for (const year of years) races.push(...parseF1Schedule((await f1Schedule(year)).data).filter((race) => race.start > now && race.start <= latest));
    const weekends: F1Weekend[] = [];
    for (const race of races) {
      let drivers = parseF1DriverStandings((await f1DriverStandings(race.season)).data);
      let constructors = parseF1ConstructorStandings((await f1ConstructorStandings(race.season)).data);
      if (drivers.length === 0) drivers = parseF1DriverStandings((await f1DriverStandings(race.season - 1)).data);
      if (constructors.length === 0) constructors = parseF1ConstructorStandings((await f1ConstructorStandings(race.season - 1)).data);
      if (drivers.length >= 6 && constructors.length >= 2) weekends.push({ race, drivers, constructors });
    }
    return weekends;
  } catch (error) {
    console.error("Could not read the Formula 1 schedule or standings:", error instanceof Error ? error.message : "Unknown error");
    return null;
  }
}

/**
 * Upcoming ATP and WTA matches over the look-ahead: one request per tour (two pages at most), all on the free plan.
 * Returns null when neither tour could be read.
 */
async function loadTennisMatches(now: number, lookaheadHours: number): Promise<TennisMatch[] | null> {
  const from = utcDayKey(now);
  const to = utcDayKey(now + lookaheadHours * 3_600_000);
  const matches = new Map<number, TennisMatch>();
  let failures = 0;
  for (const tour of ["atp", "wta"] as const) {
    try {
      for (let page = 0; page < 2; page++) {
        const response = await tennisUpcomingMatches(tour, from, to, page * TENNIS_PAGE_LIMIT);
        const rows = response.data.data ?? [];
        for (const item of rows) {
          const match = parseTennisMatch(item);
          // The tour filter selects the tour; the match's own field can be empty on older rows.
          if (match) matches.set(match.id, { ...match, tour: match.tour || tour });
        }
        if (rows.length < TENNIS_PAGE_LIMIT || response.data.meta?.has_more === false) break;
      }
    } catch (error) {
      failures++;
      console.error(`Could not read upcoming ${tour.toUpperCase()} matches:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return failures === 2 ? null : [...matches.values()];
}

/**
 * All teams' scoring for a season, read once per run, keyed by API-Sports team ID and by full team name. The
 * standings request comes first; when the plan refuses it (or it is empty), the season's NFL results that the data
 * worker already stored are used instead, so the points lines still work on the free plan.
 */
async function nflForms(season: number, cache: Map<number, Promise<Map<number | string, NflTeamForm>>>, client: CandidateQueryExecutor): Promise<Map<number | string, NflTeamForm>> {
  let pending = cache.get(season);
  if (!pending) {
    pending = (async () => {
      const forms = new Map<number | string, NflTeamForm>();
      try {
        for (const [id, form] of parseNflStandings((await nflStandings(season)).data)) forms.set(id, form);
      } catch (error) {
        console.error(`Could not read NFL standings for season ${season}:`, error instanceof Error ? error.message : "Unknown error");
      }
      if (forms.size > 0) return forms;
      try {
        // The NFL regular season starts in September of the season year.
        const rows = await client.query(
          `SELECT home_team, away_team, home_score, away_score FROM data_sport_results
           WHERE network = $1 AND sport = 'nfl' AND kickoff >= $2`,
          [NETWORK.name, `${season}-08-01T00:00:00Z`],
        );
        for (const [name, form] of nflFormsFromResults(rows.rows.map((row: Record<string, unknown>) => ({
          homeTeam: String(row.home_team), awayTeam: String(row.away_team), homeScore: Number(row.home_score), awayScore: Number(row.away_score),
        })))) forms.set(name, form);
      } catch (error) {
        console.error("Could not read stored NFL results:", error instanceof Error ? error.message : "Unknown error");
      }
      return forms;
    })();
    cache.set(season, pending);
  }
  return pending;
}


/** The optional region box of a USGS template (all four corners, or none for the whole world). */
export function regionBbox(query: Record<string, unknown>): { minLatitude: number; maxLatitude: number; minLongitude: number; maxLongitude: number } | undefined {
  const keys = ["minLatitude", "maxLatitude", "minLongitude", "maxLongitude"] as const;
  if (keys.every((key) => typeof query[key] === "number")) {
    return { minLatitude: query.minLatitude as number, maxLatitude: query.maxLatitude as number, minLongitude: query.minLongitude as number, maxLongitude: query.maxLongitude as number };
  }
  return undefined;
}

/** The last 30 days of football results (three 10-day requests), for each team's recent goals. Null when unreadable. */
async function loadRecentFootball(competitions: readonly string[], now: number): Promise<{ byTeam: Map<string, number[]>; average: number | null } | null> {
  try {
    const raw: unknown[] = [];
    for (let chunk = 3; chunk >= 1; chunk--) {
      const dateTo = new Date(now - (chunk - 1) * 10 * 86_400_000 - 86_400_000).toISOString().slice(0, 10);
      const dateFrom = new Date(now - chunk * 10 * 86_400_000).toISOString().slice(0, 10);
      const response = await footballDataMatchesBetween(competitions, dateFrom, dateTo);
      raw.push(...((response.data as { matches?: unknown[] }).matches ?? []));
    }
    return recentGoalsByTeam(raw);
  } catch (error) {
    console.error("Could not read recent football results; goals markets are skipped this run:", error instanceof Error ? error.message : "Unknown error");
    return null;
  }
}

/** True on Saturday and Sunday in Lagos (UTC+1), when weekdaysOnly templates do not open. */
/** Pure: the day of the week in Lagos (UTC+1), 0 Sunday to 6 Saturday. */
export function lagosWeekday(nowMs: number): number {
  return new Date(nowMs + 3_600_000).getUTCDay();
}

export function isLagosWeekend(nowMs: number): boolean {
  const day = new Date(nowMs + 3_600_000).getUTCDay();
  return day === 0 || day === 6;
}

export async function generateNextMarketCandidate(
  fixedCategory?: MarketProposalInput["category"],
  /** A retry run: only these templates are tried (the ones that could not be made earlier today). */
  onlyTemplateIds?: ReadonlySet<string>,
): Promise<{
  category: MarketProposalInput["category"];
  considered: number;
  inserted: number;
  duplicates: number;
  invalid: number;
  priceUnavailable: number;
  tooLate: number;
  fixturesUnavailable: number;
  /** Skipped because the template's group reached its MARKET_GENERATION_DAILY_PER_GROUP quota today. */
  limited: number;
  /** Templates that could not be made this run (no data, no fixtures, or an invalid proposal), for the retry runs. */
  failedTemplateIds: string[];
}> {
  // MARKET_GENERATION_SKIP_SOURCES (e.g. "api-nba") stops new markets from those sources on this network only, so a
  // free provider plan can serve the other network. Markets already open still collect evidence and settle normally.
  const skipped = skippedSources(process.env.MARKET_GENERATION_SKIP_SOURCES);
  // Paid-later sources (Milestone 3): built but switched off until the owner pays and lists them in
  // MARKET_GENERATION_ENABLE_SOURCES (for example "livetennisapi"). The site shows "Not available yet" meanwhile.
  const enabled = skippedSources(process.env.MARKET_GENERATION_ENABLE_SOURCES);
  for (const source of PAID_LATER_SOURCES) if (!enabled.has(source)) skipped.add(source);
  // Discover templates become one template per discovered Asset Chain token (AssetClaw's list, thin pools left out).
  const templates = await withDiscoveredTokens(readTemplates().filter((template) => !skipped.has(template.sourceId.trim().toLowerCase())));
  if (skipped.size > 0) console.log(`Not generating markets from: ${[...skipped].join(", ")} (MARKET_GENERATION_SKIP_SOURCES).`);
  const shortWindow = templates.filter((template) => !template.fixtures && template.closeAfterMinutes < MIN_REVIEWABLE_CLOSE_MINUTES);
  if (shortWindow.length > 0) {
    console.warn(
      `Templates closing in under ${MIN_REVIEWABLE_CLOSE_MINUTES} minutes may expire before they can be reviewed, approved and published: ` +
      shortWindow.map((template) => template.id).join(", "),
    );
  }
  const enabledCategories = [...new Set(templates.map((template) => template.category))];
  const { category, result } = await generateWithinNextCategory(async (category, client) => {
    // MARKET_GENERATION_DAILY_PER_GROUP: each group's templates are rotated by day and capped (see generationLimit.ts).
    // Owner, 14 December 2026: every configured market opens. A daily limit applies only when
    // MARKET_GENERATION_DAILY_PER_CATEGORY is set to a number (sports, weekly, monthly, yearly and release markets are
    // never limited). The older per-group quota (MARKET_GENERATION_DAILY_PER_GROUP) applies only when
    // MARKET_GENERATION_DAILY_PER_GROUP_ENABLED=true as well, so a leftover setting no longer holds markets back.
    const perCategory = dailyPerCategoryLimit();
    const perGroup = perCategory || process.env.MARKET_GENERATION_DAILY_PER_GROUP_ENABLED?.trim().toLowerCase() !== "true"
      ? null : dailyPerGroupLimit();
    // Owner, 22 Dec 2026: SHALOM's, WNT's and AssetClaw's own markets come out every day. Their templates are tried on
    // every run, not only on their category's turn, so a run that misses one (AssetClaw slow, a pool briefly thin, the
    // previous market not yet released) is made up half an hour later. The open-market check below still allows only
    // one market per template at a time.
    // A retry run tries just the listed templates, whatever their category (SHALOM, WNT and AssetClaw run with every
    // category, so their failures can be listed under any of them).
    const inCategory = templates.filter((template) => onlyTemplateIds
      ? onlyTemplateIds.has(template.id)
      : template.category === category || isEveryRunTemplate(template));
    // With no limit, every daily market still gets one question per asset a day (Bitcoin "above" or "below", never
    // both), so two markets on the same asset never contradict each other.
    const selected = perCategory ? planDailyTemplates(inCategory, lagosDayIndex(), perCategory)
      : perGroup ? rotateTemplatesForDay(inCategory, lagosDayIndex(), perGroup)
      : planDailyTemplates(inCategory, lagosDayIndex(), UNLIMITED_PER_CATEGORY);
    if (selected.length === 0) {
      if (onlyTemplateIds) {
        return { considered: 0, inserted: 0, duplicates: 0, invalid: 0, priceUnavailable: 0, tooLate: 0, fixturesUnavailable: 0, limited: 0, failedTemplateIds: [] };
      }
      throw new Error(`No approved generation templates are configured for ${category}.`);
    }
    // Per category: SHALOM and WNT always open but still use slots (their ids are in the count; they skip the check).
    const dailyInCategory = inCategory.filter(isDailyTemplate);
    // Per group (old): alwaysGenerate templates are outside the quota.
    const quotaTemplates = selected.filter((template) => !template.alwaysGenerate);
    const quotaFor = (templateId: string) => {
      if (perCategory) {
        const template = selected.find((item) => item.id === templateId);
        return template && !template.alwaysGenerate ? categoryQuotaFor(templateId, dailyInCategory, perCategory) : undefined;
      }
      return perGroup && quotaTemplates.some((template) => template.id === templateId)
        ? groupQuotaFor(templateId, quotaTemplates, perGroup) : undefined;
    };
    const fixtureTemplates = selected.filter((template) => template.fixtures !== undefined);
    const releaseTemplates = selected.filter((template) => template.release?.calendar === "bls");
    const officialTemplates = selected.filter((template) => template.release?.calendar === "official");
    const standardTemplates = selected.filter((template) => template.fixtures === undefined && template.release === undefined
      && !(template.weekdaysOnly && isLagosWeekend(Date.now()))
      && (template.openOnLagosWeekday === undefined || lagosWeekday(Date.now()) === template.openOnLagosWeekday));
    let inserted = 0, duplicates = 0, invalid = 0, priceUnavailable = 0, tooLate = 0, fixturesUnavailable = 0, limited = 0;
    // Owner, 23 Dec 2026: templates that fail are tried again in the retry runs later in the morning.
    const failed = new Set<string>();
    const now = Date.now();

    // Work out each template's close and resolve times; a fixed daily close that is too close is skipped.
    const due: Array<{ template: GenerationTemplate; times: MarketTimes }> = [];
    for (const template of standardTemplates) {
      const scheduled = template.window === "day"
        ? dayWindowTimes(template, String(template.query.startDate ?? ""), now)
        : template.window !== undefined
          ? windowMarketTimes(template, String(template.query.endDate ?? ""), now)
          : resolveMarketTimes(template, now);
      const times = scheduled ? withStakingCutoff(scheduled, NETWORK.name, MAINNET_STAKING_CUTOFF_MINUTES, template.stakingCutoffMinutes ?? 0) : null;
      // Staking must stay open long enough to be worth listing once its cutoff is taken off.
      if (!times || times.closesAt - now < MIN_OPEN_MINUTES * 60_000) {
        tooLate++;
        continue;
      }
      // A FRED day market opens only for a Monday to Thursday figure (see fredObservationDay).
      if (template.observeFredDay && !fredObservationDay(times).opens) continue;
      due.push({ template, times });
    }

    // A price-relative template that already has a live candidate needs no price lookup.
    // Checking first means the retries scheduled through the morning cost nothing once the day's batch exists.
    const hashByTemplate = new Map<string, string>();
    const identityHash = (template: GenerationTemplate) => createDynamicCandidateHash({
      category: template.category,
      dynamicKey: dynamicKeyFor(template),
      closeAfterMinutes: template.closeAfterMinutes,
      resolveAfterMinutes: template.resolveAfterMinutes,
    });
    for (const { template } of due) {
      if (!hasTemplateIdentity(template)) continue;
      hashByTemplate.set(template.id, identityHash(template));
    }
    // Owner, 14 Dec 2026: no contradictions. A market whose exact opposite is still open waits until that one closes.
    const twins = oppositeTwins(inCategory);
    const twinHashes = new Map<string, string[]>();
    for (const { template } of due) {
      const opposite = (twins.get(template.id) ?? []).filter(hasTemplateIdentity);
      if (opposite.length > 0) twinHashes.set(template.id, opposite.map(identityHash));
    }
    const activeHashes = await findActiveCandidateHashes([...new Set([...hashByTemplate.values(), ...[...twinHashes.values()].flat()])], client);
    const notActive = due.filter(({ template }) => {
      const hash = hashByTemplate.get(template.id);
      if (hash !== undefined && activeHashes.has(hash)) {
        duplicates++;
        return false;
      }
      if ((twinHashes.get(template.id) ?? []).some((twinHash) => activeHashes.has(twinHash))) {
        duplicates++;
        return false;
      }
      return true;
    });
    // AssetClaw (owner, 13 Dec 2026): each market type on its own clock. A type opens again only once its last market
    // has closed (the active-candidate check above), so a 24-hour type comes every 24 hours and the 7-day type every 7
    // days; one type never waits for another.
    const pending = notActive;

    // Current value per template. One CoinGecko request covers every CoinGecko template; one DeFiLlama
    // price call and at most one DeFiLlama protocol-list call cover every DeFiLlama template; FRED needs
    // one small request per distinct series; ExchangeRate-API needs one request per base currency.
    const spotByTemplate = new Map<string, number>();
    // The 24-hour change and 7-day trend that come with a CoinGecko price, shown on the card.
    const trendByTemplate = new Map<string, { change24h: number | null; trend: number[] | null }>();
    const dynamicTemplates = pending.map(({ template }) => template).filter(isDynamicTemplate);
    const coingeckoTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "coingecko");
    if (coingeckoTemplates.length > 0) {
      // One request per quote currency (dollar markets share one; a naira or rand market is priced in its own currency).
      for (const [currency, group] of groupByQuoteCurrency(coingeckoTemplates)) {
        try {
          const rows = await fetchCoinMarketsByIds(
            group.map((template) => String(template.query.coinId ?? "")),
            currency,
            { withTrend: true },
          );
          for (const template of group) {
            const row = rows.get(String(template.query.coinId ?? "").toLowerCase());
            if (!row) continue;
            // Price markets use the price; supply and volume markets use the market cap or 24-hour volume.
            const kind = coinMetricKind(template.metric);
            const value = kind === "market_cap" ? row.marketCap
              : kind === "total_volume" ? row.totalVolume
              : kind === "supply" ? (row.marketCap !== null && row.currentPrice !== null ? supplyFromMarketCap(row.marketCap, row.currentPrice) : null)
              : row.currentPrice;
            if (value === null) continue;
            spotByTemplate.set(template.id, value);
            // The card's 24-hour change and trend describe the price, so only price markets carry them.
            if (kind === "price") trendByTemplate.set(template.id, { change24h: row.change24h, trend: row.trend });
          }
        } catch (error) {
          console.error(
            `Could not read current ${currency.toUpperCase()} prices; those price-relative templates are skipped this run:`,
            error instanceof Error ? error.message : "Unknown error",
          );
        }
      }
    }
    // "Higher than the last 24 hours" average-price markets (owner, 22 Dec 2026: one market per 24-hour token): the line
    // is the token's average price over the 24 hours before the market opens, not its price now.
    for (const template of coingeckoTemplates.filter(isAverageVersusLastDayTemplate)) {
      if (!spotByTemplate.has(template.id)) continue;
      try {
        spotByTemplate.set(template.id, await lastDayAveragePrice(String(template.query.coinId), quoteCurrencyOf(template.query), now));
      } catch (error) {
        spotByTemplate.delete(template.id);
        console.log(`No 24-hour average for template ${template.id}; skipped this run:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
    const defillamaTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "defillama");
    if (defillamaTemplates.length > 0) {
      try {
        const spots = await fetchDefiLlamaSpots(defillamaTemplates.map((template) => ({
          id: template.id,
          metric: template.metric.trim(),
          chain: typeof template.query.chain === "string" ? template.query.chain : undefined,
          tokenAddress: typeof template.query.tokenAddress === "string" ? template.query.tokenAddress : undefined,
          protocol: typeof template.query.protocol === "string" ? template.query.protocol : undefined,
          poolId: typeof template.query.poolId === "string" ? template.query.poolId : undefined,
        })));
        for (const [id, value] of spots) spotByTemplate.set(id, value);
      } catch (error) {
        console.error(
          "Could not read current DeFiLlama values; DeFiLlama price-relative templates are skipped this run:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }
    const fredTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "fred");
    if (fredTemplates.length > 0) {
      try {
        const spots = await fetchFredSpots(fredTemplates.map((template) => ({
          id: template.id,
          seriesId: String(template.query.seriesId ?? ""),
          units: typeof template.query.units === "string" ? template.query.units : undefined,
        })));
        for (const [id, value] of spots) spotByTemplate.set(id, value);
      } catch (error) {
        console.error(
          "Could not read current FRED values; FRED price-relative templates are skipped this run:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }
    // CoinMarketCap RWA: one request for every tokenized-asset template (1 credit for up to 250 assets).
    const cmcTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "coinmarketcap-rwa");
    const cmcRwaTemplates = cmcTemplates.filter((template) => (CMC_RWA_METRICS as readonly string[]).includes(template.metric.trim()));
    const cmcCategoryTemplates = cmcTemplates.filter((template) => template.metric.trim() === "category_market_cap");
    if (cmcCategoryTemplates.length > 0) {
      try {
        const { categories } = await fetchCmcCategories();
        for (const template of cmcCategoryTemplates) {
          try {
            const value = findCmcCategory(categories, String(template.query.cmcCategory ?? "")).market_cap;
            if (typeof value === "number" && Number.isFinite(value) && value > 0) spotByTemplate.set(template.id, value);
          } catch (error) {
            console.error(`Could not read the line for ${template.id}:`, error instanceof Error ? error.message : "Unknown error");
          }
        }
      } catch (error) {
        console.error("Could not read CoinMarketCap categories; category templates are skipped this run:", error instanceof Error ? error.message : "Unknown error");
      }
    }
    // Crypto market figures (owner, 28 Dec 2026): one request per kind of figure.
    const cmcMarketTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === CMC_MARKET_SOURCE);
    if (cmcMarketTemplates.length > 0) {
      if (!process.env.COINMARKETCAP_API_KEY?.trim()) {
        console.log(`COINMARKETCAP_API_KEY is not set; ${cmcMarketTemplates.length} CoinMarketCap template(s) skipped.`);
      } else {
        const spots = await fetchCmcMarketSpots(cmcMarketTemplates.map((template) => template.metric.trim()));
        for (const template of cmcMarketTemplates) {
          const metric = template.metric.trim();
          const value = isCmcMarketMetric(metric) ? spots.get(metric) : undefined;
          if (typeof value === "number" && Number.isFinite(value) && value > 0) spotByTemplate.set(template.id, value);
        }
      }
    }
    const cmcCoinTemplates = cmcTemplates.filter((template) => template.metric.trim() === "market_cap");
    if (cmcCoinTemplates.length > 0) {
      try {
        const quotes = await fetchCmcCoinQuotes(cmcCoinTemplates.map((template) => String(template.query.cmcSlug ?? "")));
        for (const template of cmcCoinTemplates) {
          const value = quotes.get(String(template.query.cmcSlug ?? "").toLowerCase())?.market_cap;
          if (typeof value === "number" && Number.isFinite(value) && value > 0) spotByTemplate.set(template.id, value);
        }
      } catch (error) {
        console.error(
          "Could not read CoinMarketCap coin quotes; CoinMarketCap treasury templates are skipped this run:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }
    const rwaPipeTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "rwapipe");
    if (rwaPipeTemplates.length > 0) {
      const funds = await fetchRwaPipeFunds(rwaPipeTemplates.map((template) => String(template.query.fundSymbol ?? "")));
      for (const template of rwaPipeTemplates) {
        const fund = funds.get(String(template.query.fundSymbol ?? "").toUpperCase());
        const value = template.metric.trim() === "total_tvl" ? fund?.total_tvl : fund?.apy;
        if (typeof value === "number" && Number.isFinite(value) && value > 0) spotByTemplate.set(template.id, value);
      }
    }
    if (cmcRwaTemplates.length > 0) {
      try {
        const quotes = await fetchCmcRwaQuotes(cmcRwaTemplates.map((template) => String(template.query.rwaSlug ?? "")));
        for (const template of cmcRwaTemplates) {
          const quote = quotes.get(String(template.query.rwaSlug ?? "").toLowerCase());
          const value = quote ? quote[template.metric.trim() as typeof CMC_RWA_METRICS[number]] : null;
          if (typeof value === "number" && Number.isFinite(value) && value > 0) spotByTemplate.set(template.id, value);
        }
      } catch (error) {
        console.error(
          "Could not read CoinMarketCap RWA quotes; CoinMarketCap RWA templates are skipped this run:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }
    const exchangeRateTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "exchangerate");
    if (exchangeRateTemplates.length > 0) {
      try {
        const spots = await fetchExchangeRateSpots(exchangeRateTemplates.map((template) => ({
          id: template.id,
          base: String(template.query.base ?? ""),
          quote: String(template.query.quote ?? ""),
        })));
        for (const [id, value] of spots) spotByTemplate.set(id, value);
      } catch (error) {
        console.error(
          "Could not read current exchange rates; ExchangeRate-API price-relative templates are skipped this run:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }
    // RWA > African stocks (27 Dec 2026): NGX closes from NGN Market, other exchanges from Mansa. A missing key skips
    // these templates quietly (one line in the log), so nothing fails before the owner adds it.
    const ngnTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === NGN_MARKET_SOURCE);
    if (ngnTemplates.length > 0) {
      if (!ngnMarketKey()) {
        console.log(`NGN_MARKET_API_KEY is ${ngnMarketKeyProblem()}; ${ngnTemplates.length} NGX template(s) skipped.`);
      } else {
        try {
          const spots = await fetchNgnMarketSpots(ngnTemplates.map((template) => String(template.query.stockIndex ?? "")));
          for (const template of ngnTemplates) {
            const value = spots.get(String(template.query.stockIndex ?? "").trim().toUpperCase());
            if (typeof value === "number" && Number.isFinite(value) && value > 0) spotByTemplate.set(template.id, value);
          }
        } catch (error) {
          console.error("Could not read NGN Market; NGX templates are skipped this run:", error instanceof Error ? error.message : "Unknown error");
        }
      }
    }
    const mansaTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === MANSA_SOURCE);
    if (mansaTemplates.length > 0) {
      if (!mansaConfigured()) {
        console.log(`Neither MANSA_API_KEY nor APIFY_API_TOKEN is set in a form the bot can use (${process.env.MANSA_API_KEY?.trim() || process.env.APIFY_API_TOKEN?.trim() ? "one is set but refused" : "neither is set"}); ${mansaTemplates.length} African exchange template(s) skipped.`);
      } else {
        const spots = await fetchMansaSpots(mansaTemplates.map((template) => ({
          id: template.id,
          exchangeCode: String(template.query.exchangeCode ?? ""),
          indexName: typeof template.query.indexName === "string" ? template.query.indexName : undefined,
          ticker: typeof template.query.ticker === "string" ? template.query.ticker : undefined,
        })));
        for (const [id, value] of spots) if (Number.isFinite(value) && value > 0) spotByTemplate.set(id, value);
      }
    }
    // Milestone 3 Regional lines: a place's recent average (Open-Meteo) or the previous period's count (USGS, FIRMS, Wikipedia).
    for (const template of dynamicTemplates) {
      const source = template.sourceId.trim().toLowerCase();
      try {
        let value: number | null = null;
        if (source === WEATHER_SOURCE && typeof template.query.kind === "string") {
          value = await openMeteoRecentLine(template.query.kind as OpenMeteoKind, Number(template.query.latitude), Number(template.query.longitude), now);
        } else if (source === AFRIFLUX_SOURCE) {
          // The app's own daily average money in over its latest 7 complete days, moved by the template's percentage.
          if (!afrifluxKey()) continue;
          value = await afrifluxDayLine(String(template.query.venue), String(template.query.startDate), template.targetOffsetPercent ?? 0);
          if (value === null || value <= 0) continue;
        } else if (source === ASSET_CHAIN_NETWORK_SOURCE) {
          // Asset Chain network day markets: the daily average of transactions or value locked, or the median day of DEX
          // volume, over the 7 days before the market's day, rounded like every one-day count line.
          const week = lineWeekBefore(String(template.query.startDate));
          value = dailyCountLine(await assetChainNetworkWeekLine(template.metric, week.startDate, week.endDate), template.comparison);
        } else if (WINDOW_SOURCES.has(source)) {
          // One-day count markets: the line is the daily average of the 7 days before the market's day.
          const week = lineWeekBefore(String(template.query.startDate));
          let weekTotal: number | null = null;
          if (source === "usgs") {
            weekTotal = (await usgsCount(week.startDate, week.endDate, Number(template.query.minMagnitude), regionBbox(template.query))).data.count;
          } else if (source === "nasa-firms") {
            if (!firmsMapKey()) {
              // Said once per template, so the run log shows why the fire markets are skipped (24 Dec 2026).
              console.log(`NASA FIRMS key is ${process.env.NASA_FIRMS_MAP_KEY?.trim() ? "set but not in the expected form (16 to 64 letters and digits)" : "not set"}; ${template.id} skipped.`);
              continue;
            }
            weekTotal = (await firmsCount(String(template.query.country), week.startDate, 7)).data.count;
          } else if (source === "wikipedia") {
            weekTotal = (await wikipediaViews(String(template.query.article), week.startDate, week.endDate)).data.views;
          }
          if (weekTotal !== null) value = dailyCountLine(weekTotal / 7, template.comparison);
        }
        // A count of zero is a real line ("more than 0"); only an unreadable value skips the market.
        if (value !== null && Number.isFinite(value) && value >= 0) spotByTemplate.set(template.id, value);
      } catch (error) {
        console.error(`Could not read the line for ${template.id}:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
    const allAssetChainTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "assetchain");
    const isPoolTemplate = (template: GenerationTemplate) => (ASSET_CHAIN_POOL_METRICS as readonly string[]).includes(template.metric.trim());
    const poolTemplates = allAssetChainTemplates.filter(isPoolTemplate);
    const assetChainTemplates = allAssetChainTemplates.filter((template) => !isPoolTemplate(template));
    if (poolTemplates.length > 0) {
      // Market cap and volume of tokens priced by their Asset Chain pool. The quote tokens' USD prices share one
      // CoinGecko request; each pool is read once, a minute in the past so the block is confirmed.
      try {
        const quoteIds = [...new Set(poolTemplates.map((template) => String(template.query.quoteCoinId ?? "")))];
        const quotes = await fetchCoinMarketsByIds(quoteIds);
        const chain = await viemChainReader();
        const pools = await viemPoolReader();
        const readings = new Map<string, Awaited<ReturnType<typeof readPoolMarketAt>> | null>();
        for (const template of poolTemplates) {
          const key = `${template.query.tokenAddress}|${template.query.poolAddress}|${template.query.quoteCoinId}`;
          if (!readings.has(key)) {
            const quoteUsd = quotes.get(String(template.query.quoteCoinId))?.currentPrice;
            try {
              readings.set(key, quoteUsd ? await readPoolMarketAt(chain, pools, {
                tokenAddress: String(template.query.tokenAddress), poolAddress: String(template.query.poolAddress),
                tokenSymbol: typeof template.query.tokenSymbol === "string" ? template.query.tokenSymbol : undefined,
                quoteUsd, observationMs: now - 60_000,
              }) : null);
            } catch (error) {
              console.error(`Could not read Asset Chain pool ${template.query.poolAddress}:`, error instanceof Error ? error.message : "Unknown error");
              readings.set(key, null);
            }
          }
          const reading = readings.get(key);
          const value = reading ? reading[template.metric.trim() as typeof ASSET_CHAIN_POOL_METRICS[number]] : null;
          if (typeof value === "number" && Number.isFinite(value) && value > 0) spotByTemplate.set(template.id, value);
        }
      } catch (error) {
        console.error("Could not read Asset Chain pool markets; they are skipped this run:", error instanceof Error ? error.message : "Unknown error");
      }
    }
    if (assetChainTemplates.length > 0) {
      try {
        const spots = await fetchAssetChainSpots(assetChainTemplates.map((template) => ({
          id: template.id,
          metric: template.metric.trim(),
          tokenAddress: String(template.query.tokenAddress ?? ""),
          tokenSymbol: typeof template.query.tokenSymbol === "string" ? template.query.tokenSymbol : undefined,
        })));
        for (const [id, value] of spots) spotByTemplate.set(id, value);
      } catch (error) {
        console.error(
          "Could not read Asset Chain token data; token templates are skipped this run:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }

    // AssetClaw's Asset Chain Pulse (19 Dec 2026): the line is the Pulse now, never a fixed number, so the market asks
    // whether it will be higher when it is read, not whether it stays above a level it is already far past.
    const pulseTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "assetclaw" && template.metric.trim() === "chain_pulse");
    if (pulseTemplates.length > 0) {
      try {
        const card = await fetchGenesisCardSnapshot("chain_pulse", now);
        if (card && card.kind === "pulse" && typeof card.score === "number" && Number.isFinite(card.score) && card.score > 0) {
          for (const template of pulseTemplates) spotByTemplate.set(template.id, card.score);
        }
      } catch (error) {
        console.error("Could not read AssetClaw's Pulse; the Pulse market is skipped this run:", error instanceof Error ? error.message : "Unknown error");
      }
    }

    // AssetClaw median-price markets: each token's deepest pool now, pinned into the market so it settles on the same pool.
    const assetClawTokens = pending.map(({ template }) => template).filter(isAssetClawMedianTemplate)
      .map((template) => String(template.query.tokenAddress ?? "").toLowerCase());
    // Thin-pool guard: no new market on a token AssetClaw flags (thin, hidden, revoked, low safety) or whose pools hold
    // less than ASSETCLAW_MIN_LIQUIDITY_USD ($1,000 by default; $500 for SHALOM and WNT): a thin pool can be pushed at
    // the settlement minute.
    const assetClawInfo = assetClawTokens.length > 0 ? await fetchAssetClawTokenInfo(assetClawTokens) : new Map<string, AssetClawToken>();
    const assetClawPools = new Map<string, string>();
    for (const [address, token] of assetClawInfo) {
      const check = assetClawTokenEligible(token, minLiquidityUsdFor(address));
      if (check.ok && token.mainPool) assetClawPools.set(address, token.mainPool);
      else if (!check.ok) console.log(`AssetClaw token ${token.symbol ?? address} skipped by the thin-pool guard: ${check.reason}.`);
    }
    // The card's snapshot (median price at listing, its 24-hour move, the last day's prices), once per token per run.
    const assetClawSnapshots = new Map<string, Promise<AssetClawListingSnapshot | null>>();
    const assetClawSnapshot = (token: string, pool: string) => {
      const key = `${token}:${pool}`;
      if (!assetClawSnapshots.has(key)) {
        assetClawSnapshots.set(key, fetchAssetClawListingSnapshot(token, pool, now).catch((error) => {
          console.log(`No AssetClaw card snapshot for ${token}:`, error instanceof Error ? error.message : "Unknown error");
          return null;
        }));
      }
      return assetClawSnapshots.get(key)!;
    };

    for (const { template, times } of pending) {
      let target: ResolvedTarget = { value: template.targetValue ?? 0, question: template.question, description: template.description };
      let proposalTemplate: GenerationTemplate = template;
      if (isDynamicTemplate(template)) {
        const spot = spotByTemplate.get(template.id);
        if (spot === undefined) {
          // Name the template, so the log says exactly which market was skipped and why.
          console.log(`No current value for template ${template.id} (${template.sourceId}); skipped this run.`);
          priceUnavailable++; failed.add(template.id);
          continue;
        }
        try {
          // "Unchanged means refund" markets start from the exact current value, never a rounded one.
          // Regional lines are already rounded (and a count's line may be 0), so they are used as they are.
          const regionalLine = WINDOW_SOURCES.has(template.sourceId.trim().toLowerCase())
            || (template.sourceId.trim().toLowerCase() === WEATHER_SOURCE && typeof template.query.kind === "string")
            || template.sourceId.trim().toLowerCase() === AFRIFLUX_SOURCE;
          const value = template.refundIfUnchanged || regionalLine
            ? spot
            : computeDynamicTarget(spot, template.targetOffsetPercent ?? 0, template.targetRounding);
          target = {
            value,
            question: applyTargetToText(template.question, value),
            description: applyTargetToText(template.description, value),
          };
        } catch {
          invalid++; failed.add(template.id);
          continue;
        }
        // What the data looked like when this market was generated. It is shown on the card for context and is
        // never used to resolve the market.
        const extras = trendByTemplate.get(template.id);
        const snapshot = {
          value: spot,
          at: new Date(now).toISOString(),
          ...(extras?.change24h !== null && extras?.change24h !== undefined ? { change24h: extras.change24h } : {}),
          ...(extras?.trend ? { trend: extras.trend } : {}),
        };
        proposalTemplate = { ...template, query: { ...template.query, snapshot } as GenerationTemplate["query"] };
      }
      // RWA > Wealth: the Support admin's line for this week; none set, no market.
      if (template.supportLine) {
        let line: number | null = null;
        try {
          line = await currentWealthLine(template.supportLine.key, now);
        } catch (error) {
          console.error(`Could not read the Wealth line for ${template.id}:`, error instanceof Error ? error.message : "Unknown error");
        }
        if (line === null) {
          console.log(`No Wealth line set this week for ${template.supportLine.key}; ${template.id} skipped.`);
          priceUnavailable++; failed.add(template.id);
          continue;
        }
        target = { ...target, question: target.question.replaceAll("{{line}}", lineText(line)), description: target.description.replaceAll("{{line}}", lineText(line)) };
        proposalTemplate = { ...proposalTemplate, query: { ...proposalTemplate.query, person: template.supportLine.key, lineBillions: line } as GenerationTemplate["query"] };
      }
      // AfriFlux head-to-head (fixed line of 0): both apps must be big enough this week (deep audit D1), one credit each.
      if (template.sourceId.trim().toLowerCase() === AFRIFLUX_SOURCE && typeof template.query.versusVenue === "string") {
        let bigEnough = false;
        try {
          bigEnough = afrifluxKey() !== "" && await afrifluxPairBigEnough(String(template.query.venue), template.query.versusVenue, new Date(now).toISOString().slice(0, 10));
        } catch (error) {
          console.error(`Could not read AfriFlux for ${template.id}:`, error instanceof Error ? error.message : "Unknown error");
        }
        if (!bigEnough) {
          console.log(`No current value for template ${template.id} (${template.sourceId}); skipped this run.`);
          priceUnavailable++; failed.add(template.id);
          continue;
        }
      }
      if (isAssetClawMedianTemplate(template)) {
        const pool = assetClawPools.get(String(template.query.tokenAddress ?? "").toLowerCase());
        if (!pool) {
          console.log(`No eligible AssetClaw pool for template ${template.id} (missing, or below the thin-pool guard); skipped this run.`);
          priceUnavailable++; failed.add(template.id);
          continue;
        }
        // Shown on the card for context only; the market still resolves from AssetClaw's candles at resolution time.
        const snapshot = template.metric.trim() === "median_price_change_24h_pct"
          ? await assetClawSnapshot(String(template.query.tokenAddress ?? "").toLowerCase(), pool)
          : null;
        proposalTemplate = {
          ...proposalTemplate,
          query: { ...proposalTemplate.query, poolAddress: pool, ...(snapshot ? { snapshot } : {}) } as GenerationTemplate["query"],
        };
      }
      // The three Genesis markets (mints, Pulse, whale trades): what the blue card shows at listing. Context only; a
      // failed read still lists the market, and the card then shows the question without figures.
      if (isAssetClawTemplate(template) && (GENESIS_CARD_METRICS as readonly string[]).includes(template.metric.trim())) {
        const genesisCard = await fetchGenesisCardSnapshot(template.metric.trim(), now).catch((error) => {
          console.log(`No Genesis card snapshot for ${template.id}:`, error instanceof Error ? error.message : "Unknown error");
          return null;
        });
        if (genesisCard) proposalTemplate = { ...proposalTemplate, query: { ...proposalTemplate.query, genesisCard } as GenerationTemplate["query"] };
      }
      let proposalTarget = target;
      if (template.observeFredDay) {
        const filled = withFredObservationDay(proposalTemplate, target, times);
        proposalTemplate = filled.template;
        proposalTarget = filled.target;
      }
      const proposal = marketProposalSchema.safeParse(buildProposalInput(proposalTemplate, times, proposalTarget));
      if (!proposal.success) {
        invalid++; failed.add(template.id);
        continue;
      }
      // Price-relative markets change their wording with the price, so their identity is the
      // template definition. Otherwise every price move would look like a brand new candidate.
      const saved = await saveMarketCandidate({
        templateId: template.id,
        quota: quotaFor(template.id),
        proposal: proposal.data,
        closeAfterMinutes: template.closeAfterMinutes,
        resolveAfterMinutes: template.resolveAfterMinutes,
        ...(hasTemplateIdentity(template) ? { dynamicKey: dynamicKeyFor(template) } : {}),
      }, client);
      if (saved.inserted) inserted++; else if (saved.limited) limited++; else duplicates++;
    }

    // Match templates: one market per featured upcoming football match or NBA game. Each UTC start day has
    // its own quota (maxPerDay), so a busy day cannot use up the next day's slots. Football only takes
    // matches with big clubs; NBA covers every game unless the template asks for big teams. Templates asking
    // for the same competitions (football) or the same look-ahead (NBA) share their requests.
    const matchCache = new Map<string, FootballMatch[] | null>();
    const gameCache = new Map<string, NbaGame[] | null>();
    const nflGameCache = new Map<string, NflGame[] | null>();
    const tennisCache = new Map<string, TennisMatch[] | null>();
    const extraCache = new Map<string, Promise<ExtraFixture[] | F1Weekend[] | null>>();
    const nflFormCache = new Map<number, Promise<Map<number | string, NflTeamForm>>>();
    const teamPointsCache = new Map<string, Promise<number | null>>();
    // Football: the last 30 days of results in the template's competitions, read once per run for the goals lines.
    let recentFootball: { byTeam: Map<string, number[]>; average: number | null } | null | undefined;
    for (const template of fixtureTemplates) {
      const isNba = template.sourceId.trim().toLowerCase() === "api-nba";
      const isNfl = template.sourceId.trim().toLowerCase() === NFL_SOURCE;
      const isTennis = template.sourceId.trim().toLowerCase() === TENNIS_SOURCE;
      const settings = normalizeFixtureSettings(template.fixtures!, template.metric.trim(), template.sourceId);
      const active = await findActiveMatches(template.id, client);
      const existingPerDay = new Map<string, number>();
      for (const closesAt of active.values()) {
        const kickoff = Date.parse(closesAt) + settings.closeMinutesBeforeKickoff * 60_000;
        const day = utcDayKey(kickoff);
        existingPerDay.set(day, (existingPerDay.get(day) ?? 0) + 1);
      }
      let picks: Array<FootballMatch | NbaGame | NflGame | TennisMatch | ExtraFixture>;
      const extraSource = template.sourceId.trim().toLowerCase();
      if (EXTRA_SPORT_SOURCES.has(extraSource)) {
        const cacheKey = `${extraSource}|${settings.lookaheadHours}`;
        let pending = extraCache.get(cacheKey);
        if (!pending) {
          pending = extraSource === MMA_SOURCE ? loadMmaFights(now, settings.lookaheadHours)
            : extraSource === HIGHLIGHTLY_SOCCER_SOURCE ? loadHighlightlySoccer(now, settings.lookaheadHours)
            : extraSource === HIGHLIGHTLY_NHL_SOURCE ? loadHighlightlyGames(now, settings.lookaheadHours, false)
            : extraSource === HIGHLIGHTLY_NCAAB_SOURCE ? loadHighlightlyGames(now, settings.lookaheadHours, true)
            : extraSource === RUGBY_SOURCE ? loadRugbyGames(now, settings.lookaheadHours)
              : extraSource === CRICKET_SOURCE ? loadCricketMatches()
                : loadF1Weekends(now, settings.lookaheadHours);
          extraCache.set(cacheKey, pending);
        }
        const loaded = await pending;
        if (loaded === null) {
          fixturesUnavailable++; failed.add(template.id);
          continue;
        }
        const fixtures = extraSource === F1_SOURCE
          ? (loaded as F1Weekend[]).flatMap((weekend) => f1Fixtures(template.metric.trim(), weekend.race, weekend.drivers, weekend.constructors))
          : loaded as ExtraFixture[];
        picks = selectExtraFixtures(fixtures, {
          now,
          minLeadMinutes: settings.minLeadHours * 60,
          lookaheadHours: settings.lookaheadHours,
          // F1: one race a day at most, with every chosen driver.
          perDay: extraSource === F1_SOURCE ? Math.max(settings.maxPerDay, fixtures.length) : settings.maxPerDay,
          existingPerDay: extraSource === F1_SOURCE ? new Map() : existingPerDay,
          excludeIds: new Set(active.keys()),
        });
      } else if (isTennis) {
        let matches = tennisCache.get(String(settings.lookaheadHours));
        if (matches === undefined) {
          matches = await loadTennisMatches(now, settings.lookaheadHours);
          tennisCache.set(String(settings.lookaheadHours), matches);
        }
        if (matches === null) {
          fixturesUnavailable++; failed.add(template.id);
          continue;
        }
        picks = selectFeaturedTennisMatches(matches, {
          now,
          minLeadMinutes: settings.minLeadHours * 60,
          lookaheadHours: settings.lookaheadHours,
          perDay: settings.maxPerDay,
          existingPerDay,
          maxRanking: TENNIS_MAX_RANKING,
          excludeIds: new Set(active.keys()),
        });
      } else if (isNfl) {
        let games = nflGameCache.get(String(settings.lookaheadHours));
        if (games === undefined) {
          games = await loadNflGames(now, settings.lookaheadHours);
          nflGameCache.set(String(settings.lookaheadHours), games);
        }
        if (games === null) {
          fixturesUnavailable++; failed.add(template.id);
          continue;
        }
        picks = selectFeaturedNflGames(games, {
          now,
          minLeadMinutes: settings.minLeadHours * 60,
          lookaheadHours: settings.lookaheadHours,
          perDay: settings.maxPerDay,
          existingPerDay,
          minBigTeams: settings.minBigClubs,
          excludeIds: new Set(active.keys()),
        });
      } else if (isNba) {
        let games = gameCache.get(String(settings.lookaheadHours));
        if (games === undefined) {
          games = await loadNbaGames(now, settings.lookaheadHours);
          gameCache.set(String(settings.lookaheadHours), games);
        }
        if (games === null) {
          fixturesUnavailable++; failed.add(template.id);
          continue;
        }
        picks = selectFeaturedGames(games, {
          now,
          minLeadMinutes: settings.minLeadHours * 60,
          lookaheadHours: settings.lookaheadHours,
          perDay: settings.maxPerDay,
          existingPerDay,
          minBigTeams: settings.minBigClubs,
          excludeIds: new Set(active.keys()),
        });
      } else {
        const cacheKey = `${[...settings.competitions].sort().join(",")}|${settings.lookaheadHours}|${settings.bigEventLookaheadHours}`;
        let matches = matchCache.get(cacheKey);
        if (matches === undefined) {
          try {
            const dateFrom = new Date(now).toISOString().slice(0, 10);
            const dateTo = new Date(now + Math.max(settings.lookaheadHours, settings.bigEventLookaheadHours) * 3_600_000).toISOString().slice(0, 10);
            const response = await footballDataMatchesBetween(settings.competitions, dateFrom, dateTo);
            matches = (response.data.matches ?? [])
              .map((item) => parseFootballDataMatch(item))
              .filter((item): item is FootballMatch => item !== null);
          } catch (error) {
            console.error(
              "Could not read football fixtures; football match templates are skipped this run:",
              error instanceof Error ? error.message : "Unknown error",
            );
            matches = null;
          }
          matchCache.set(cacheKey, matches);
        }
        if (matches === null) {
          fixturesUnavailable++; failed.add(template.id);
          continue;
        }
        picks = selectFeaturedMatches(matches, {
          now,
          minLeadMinutes: settings.minLeadHours * 60,
          lookaheadHours: settings.lookaheadHours,
          bigEventLookaheadHours: settings.bigEventLookaheadHours,
          perDay: settings.maxPerDay,
          existingPerDay,
          minBigClubs: settings.minBigClubs,
          excludeIds: new Set(active.keys()),
        });
      }
      for (const match of picks) {
        const times = resolveFixtureTimes(Date.parse(match.kickoff), settings);
        // API-Sports serves a grey "image not available" picture for teams it has no logo of: such a link is left
        // out, so the site shows the team's initials instead (owner, 19 Dec 2026).
        const [homeCrest, awayCrest] = await Promise.all([usableLogoUrl(match.home.crest), usableLogoUrl(match.away.crest)]);
        const matchQuery = {
          ...template.query,
          matchId: match.id,
          homeTeam: match.home.name.slice(0, 80),
          awayTeam: match.away.name.slice(0, 80),
          ...(homeCrest ? { homeCrest } : {}),
          ...(awayCrest ? { awayCrest } : {}),
          ...(match.competitionName ? { competition: match.competitionName.slice(0, 80) } : {}),
          ...("query" in match && "priority" in match ? (match as ExtraFixture).query : {}),
        } as GenerationTemplate["query"];
        let target: ResolvedTarget = {
          value: template.targetValue ?? 0,
          question: fillMatchText(template.question, match),
          description: fillMatchText(template.description, match),
        };
        if (template.targetMode === "format_line") {
          // Tennis total games: the line comes from the match format and tour. Cricket runs and wickets: from the
          // format and the competition. Unknown format, no market.
          const line = extraSource === CRICKET_SOURCE
            ? cricketLine(template.metric.trim(), match as ExtraFixture)
            : tennisGamesLine(match as TennisMatch);
          if (line === null) {
            priceUnavailable++; failed.add(template.id);
            continue;
          }
          target = { value: line, question: applyTargetToText(target.question, line), description: applyTargetToText(target.description, line) };
        } else if (template.targetMode === "team_average" && !isNba && !isNfl && !isTennis) {
          // Football goals line from both teams' recent matches (Milestone 3: never a fixed 2.5). No line, no market.
          if (recentFootball === undefined) recentFootball = await loadRecentFootball(settings.competitions, now);
          const game = match as FootballMatch;
          const line = recentFootball
            ? goalsLine(recentFootball.byTeam.get(game.home.fullName.trim().toLowerCase()) ?? [],
                recentFootball.byTeam.get(game.away.fullName.trim().toLowerCase()) ?? [], recentFootball.average)
            : null;
          if (line === null) {
            priceUnavailable++; failed.add(template.id);
            continue;
          }
          target = { value: line, question: applyTargetToText(target.question, line), description: applyTargetToText(target.description, line) };
        } else if (template.targetMode === "team_average" && isNfl) {
          // NFL points line from both teams' season scoring (one standings request per run). No line, no market.
          const game = match as NflGame;
          const forms = await nflForms(nflSeasonFor(Date.parse(game.kickoff)), nflFormCache, client);
          const homeForm = (game.homeId ? forms.get(game.homeId) : undefined) ?? forms.get(game.home.fullName);
          const awayForm = (game.awayId ? forms.get(game.awayId) : undefined) ?? forms.get(game.away.fullName);
          const line = nflPointsLine(template.metric.trim(), homeForm, awayForm);
          if (line === null) {
            priceUnavailable++; failed.add(template.id);
            continue;
          }
          target = { value: line, question: applyTargetToText(target.question, line), description: applyTargetToText(target.description, line) };
        } else if (template.targetMode === "team_average") {
          // The points line comes from the API for this game. Without both teams' averages there is no line,
          // so this game gets no points market this run rather than a made-up number.
          const game = match as NbaGame;
          const season = nbaSeasonFor(Date.parse(game.kickoff));
          const [homePpg, awayPpg] = game.homeId && game.awayId
            ? await Promise.all([
                nbaPointsPerGame(game.homeId, season, teamPointsCache),
                nbaPointsPerGame(game.awayId, season, teamPointsCache),
              ])
            : [null, null];
          const line = homePpg !== null && awayPpg !== null ? nbaTeamLine(template.metric.trim(), homePpg, awayPpg) : null;
          if (line === null) {
            priceUnavailable++; failed.add(template.id);
            continue;
          }
          target = { value: line, question: applyTargetToText(target.question, line), description: applyTargetToText(target.description, line) };
        }
        const proposal = marketProposalSchema.safeParse(buildProposalInput({ ...template, query: matchQuery }, times, target));
        if (!proposal.success) {
          invalid++; failed.add(template.id);
          continue;
        }
        const saved = await saveMarketCandidate({
          templateId: template.id,
          quota: quotaFor(template.id),
          proposal: proposal.data,
          closeAfterMinutes: template.closeAfterMinutes,
          resolveAfterMinutes: template.resolveAfterMinutes,
        }, client);
        if (saved.inserted) inserted++; else if (saved.limited) limited++; else duplicates++;
      }
    }

    // Official-release templates (BLS): one market for the next scheduled release of each report, opened up to
    // lookaheadDays before it. It closes 10 minutes before the 8:30am Eastern release, reads the figure 5 minutes after,
    // and resolves 30 minutes after, well inside the validators' window. The target is the newest published figure.
    if (releaseTemplates.length > 0) {
      let schedule: BlsRelease[] | null = null;
      try { schedule = await fetchBlsSchedule(); } catch (error) {
        console.error("Could not read the BLS release calendar; release templates are skipped this run:", error instanceof Error ? error.message : "Unknown error");
      }
      // BLS allows about 25 requests a day, so a series is only read for a release that has no market yet.
      const due: Array<{ template: GenerationTemplate; next: BlsRelease }> = [];
      for (const template of releaseTemplates) {
        if (!schedule) { fixturesUnavailable++; failed.add(template.id); continue; }
        const lookahead = (template.release!.lookaheadDays ?? 7) * 86_400_000;
        const event = template.release!.event;
        const next = schedule.find((release) => release.name === event && release.at - 60 * 60_000 > now && release.at - now <= lookahead);
        if (!next) continue;
        const existing = await client.query(
          `SELECT 1 FROM market_generation_candidates WHERE template_id = $1 AND proposal->>'closesAt' = $2 LIMIT 1`,
          [template.id, new Date(next.at - 10 * 60_000).toISOString()],
        );
        if ((existing.rowCount ?? existing.rows.length) > 0) { duplicates++; continue; }
        due.push({ template, next });
      }
      const latest = due.length > 0 ? await fetchBlsLatest(due.map(({ template }) => ({
        seriesId: String(template.query.seriesId), measure: String(template.query.blsMeasure) as BlsMeasure,
      }))) : new Map();
      for (const { template, next } of due) {
        const period = referenceMonthFor(next.at);
        const reading = latest.get(`${template.query.seriesId}|${template.query.blsMeasure}`);
        // The newest published month must be the month before this release's month, or the target would be stale.
        if (!reading || reading.year * 12 + reading.month !== period.year * 12 + period.month - 1) { priceUnavailable++; failed.add(template.id); continue; }
        const value = template.targetRounding
          ? Number((Math.round(reading.value / template.targetRounding) * template.targetRounding).toFixed(4))
          : reading.value;
        const label = monthName(period.year, period.month);
        const fill = (text: string) => applyTargetToText(text.replaceAll("{{period}}", label), value);
        const times: MarketTimes = { closesAt: next.at - 10 * 60_000, observationAt: next.at + 5 * 60_000, resolvesAt: next.at + 30 * 60_000 };
        const query = { ...template.query, periodYear: period.year, periodMonth: period.month } as GenerationTemplate["query"];
        const proposal = marketProposalSchema.safeParse(buildProposalInput({ ...template, query }, times, {
          value, question: fill(template.question), description: fill(template.description),
        }));
        if (!proposal.success) { invalid++; failed.add(template.id); continue; }
        const saved = await saveMarketCandidate({
          templateId: template.id,
          quota: quotaFor(template.id),
          proposal: proposal.data,
          closeAfterMinutes: template.closeAfterMinutes,
          resolveAfterMinutes: template.resolveAfterMinutes,
        }, client);
        if (saved.inserted) inserted++; else if (saved.limited) limited++; else duplicates++;
      }
    }

    // Official-calendar templates (config/release-calendar.json): one market for the next listed announcement of each
    // event, opened up to lookaheadDays before it. It closes closeBeforeMinutes before the announcement, reads the FRED
    // figure for the entry's observation date observeAfterMinutes after it, and resolves 15 minutes later. The target is
    // the newest value FRED has now (today's rate, or the previous quarter's growth).
    if (officialTemplates.length > 0) {
      let calendar: OfficialRelease[] = [];
      try { calendar = loadReleaseCalendar(); } catch (error) {
        console.error("Could not load the official release calendar; official-release templates are skipped this run:", error instanceof Error ? error.message : "Unknown error");
        fixturesUnavailable += officialTemplates.length;
        for (const template of officialTemplates) failed.add(template.id);
      }
      // Dates submitted on the site and approved by the owner join the file's entries. If they cannot be read (for
      // example before the server has created the table), the file alone is used.
      try {
        calendar = mergeReleaseCalendars(calendar, await listApprovedReleaseEntries(client), await listScheduledReleaseEntries(client));
      } catch (error) {
        console.error("Could not read approved release dates; using the calendar file only:", error instanceof Error ? error.message : "Unknown error");
      }
      const due: Array<{ template: GenerationTemplate; next: OfficialRelease }> = [];
      for (const template of calendar.length > 0 ? officialTemplates : []) {
        const release = template.release as { event: string; lookaheadDays?: number; closeBeforeMinutes?: number };
        const next = nextRelease(calendar, release.event, now, (release.lookaheadDays ?? 7) * 86_400_000);
        if (!next) continue;
        const closesAt = next.at - (release.closeBeforeMinutes ?? 10) * 60_000;
        const existing = await client.query(
          `SELECT 1 FROM market_generation_candidates WHERE template_id = $1 AND proposal->>'closesAt' = $2 LIMIT 1`,
          [template.id, new Date(closesAt).toISOString()],
        );
        if ((existing.rowCount ?? existing.rows.length) > 0) { duplicates++; continue; }
        due.push({ template, next });
      }
      const isFred = (template: GenerationTemplate) => template.sourceId.trim().toLowerCase() === "fred";
      const isImf = (template: GenerationTemplate) => template.sourceId.trim().toLowerCase() === "imf";
      const fredDue = due.filter(({ template }) => isFred(template));
      const spots = fredDue.length > 0
        ? await fetchFredSpots(fredDue.map(({ template }) => ({
          id: template.id,
          seriesId: String(template.query.seriesId ?? ""),
          units: typeof template.query.units === "string" ? template.query.units : undefined,
        })))
        : new Map<string, number>();
      // IMF outlook: the line is the IMF's current figure for the entry's year (its observationDate's year).
      for (const { template, next } of due.filter(({ template }) => isImf(template))) {
        const indicator = String(template.query.indicator ?? ""), country = String(template.query.country ?? "");
        try {
          const value = imfMarketValue((await imfDataMapper(indicator, country)).data, indicator, country, imfYearOf(next));
          if (value !== null) spots.set(template.id, value);
        } catch (error) {
          console.error(`Could not read the IMF figure for ${template.id}:`, error instanceof Error ? error.message : "Unknown error");
        }
      }
      for (const { template, next } of due) {
        const release = template.release as { closeBeforeMinutes?: number; observeAfterMinutes?: number };
        // Validator-decided (official-release): a fixed YES target, no data read; FRED and IMF: the current value.
        const spot = isFred(template) || isImf(template) ? spots.get(template.id) : template.targetValue;
        if (spot === undefined) { priceUnavailable++; failed.add(template.id); continue; }
        // targetHalfStep (owner, 28 Dec 2026): the line sits half a step above last time's published figure (2.75% after
        // 2.7%), so a figure that is the same as last time is a clear NO and FRED's extra decimals cannot decide it.
        const value = isFred(template) && template.targetRounding
          ? Number(((Math.round(spot / template.targetRounding) + (template.targetHalfStep ? 0.5 : 0)) * template.targetRounding).toFixed(4))
          : spot;
        const fill = (text: string) => applyTargetToText(text.replaceAll("{{period}}", next.period).replaceAll("{{year}}", String(imfYearOf(next))), value);
        const observationAt = next.at + (release.observeAfterMinutes ?? 60) * 60_000;
        const times: MarketTimes = {
          closesAt: next.at - (release.closeBeforeMinutes ?? 10) * 60_000,
          observationAt,
          resolvesAt: observationAt + 15 * 60_000,
        };
        const query = (isFred(template)
          ? { ...template.query, start: next.observationDate, end: next.observationDate }
          : isImf(template)
            ? { ...template.query, year: imfYearOf(next) }
            : template.query) as GenerationTemplate["query"];
        const proposal = marketProposalSchema.safeParse(buildProposalInput({ ...template, query }, times, {
          value, question: fill(template.question), description: `${fill(template.description)} Date source: ${next.source}`.slice(0, 2000),
        }));
        if (!proposal.success) { invalid++; failed.add(template.id); continue; }
        const saved = await saveMarketCandidate({
          templateId: template.id,
          quota: quotaFor(template.id),
          proposal: proposal.data,
          closeAfterMinutes: template.closeAfterMinutes,
          resolveAfterMinutes: template.resolveAfterMinutes,
        }, client);
        if (saved.inserted) inserted++; else if (saved.limited) limited++; else duplicates++;
      }
    }

    return { considered: selected.length, inserted, duplicates, invalid, priceUnavailable, tooLate, fixturesUnavailable, limited, failedTemplateIds: [...failed] };
  }, enabledCategories, fixedCategory);

  return { category, ...result };
}
