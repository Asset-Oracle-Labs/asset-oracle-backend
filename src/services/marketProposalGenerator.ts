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
import { coinMetricKind, groupByQuoteCurrency, metricQuoteCurrency, quoteCurrencyOf } from "./coinQuote.js";
import { fetchDefiLlamaSpots } from "./rwaDataProviders.js";
import { fetchAssetChainSpots } from "./assetChainTokens.js";
import { fetchFredSpots } from "./fredSpot.js";
import { fetchExchangeRateSpots } from "./exchangeRateProvider.js";
import { footballDataMatchesBetween } from "./footballDataProvider.js";
import { nbaGamesOnDate } from "./nbaProvider.js";
import { parseNbaGame, selectFeaturedGames, type NbaGame } from "./nbaGames.js";
import { findActiveMatches } from "./footballCandidateStore.js";
import {
  FOOTBALL_DATA_COMPETITION_CODES,
  fillMatchText,
  parseFootballDataMatch,
  selectFeaturedMatches,
  utcDayKey,
  type FootballMatch,
} from "./footballDataMatches.js";
import { applyTargetToText, computeDynamicTarget, TARGET_PLACEHOLDER } from "./dynamicThreshold.js";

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
const FIXTURE_SPORT_BY_SOURCE: Record<string, "football" | "basketball"> = {
  "football-data": "football",
  "api-nba": "basketball",
};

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
  if (sourceId.trim().toLowerCase() === "api-nba") {
    const extra = metric === "total_points";
    return {
      competitions: [],
      lookaheadHours: input.lookaheadHours ?? 48,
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
  sport: z.enum(["football", "basketball", "tennis"]).optional(),
  dateOffsetDays: z.number().int().min(1).max(30).optional(),
  sourceId: z.string().trim().min(1).max(80),
  metric: z.string().trim().min(1).max(200),
  comparison: z.enum(["ABOVE", "AT_LEAST", "BELOW", "EQUALS"]),
  // A fixed target, or (with targetMode "percent_from_spot") a target worked out from the live value.
  targetValue: z.number().finite().optional(),
  targetMode: z.enum(["fixed", "percent_from_spot"]).optional(),
  targetOffsetPercent: z.number().finite().min(-50).max(50).optional(),
  targetRounding: z.number().finite().positive().optional(),
  currency: z.string().trim().min(1).max(12).optional(),
  query: z.record(z.string(), z.unknown()),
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
}).strict().superRefine((template, context) => {
  const isSports = template.category === "Sports";
  const isFixture = template.fixtures !== undefined;
  const templateSource = template.sourceId.trim().toLowerCase();
  if (isSports && template.sport !== "football" && !(isFixture && templateSource === "api-nba" && template.sport === "basketball")) {
    context.addIssue({ code: "custom", path: ["sport"], message: "Sports templates support football, and NBA game templates (basketball with the api-nba source)." });
  }
  if (isSports && isFixture && templateSource in FIXTURE_SPORT_BY_SOURCE && FIXTURE_SPORT_BY_SOURCE[templateSource] !== template.sport) {
    context.addIssue({ code: "custom", path: ["sport"], message: "The sport must match the source: football for football-data, basketball for api-nba." });
  }
  if (isSports && !isFixture && !template.query.date && template.dateOffsetDays === undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "Sports templates require query.date or dateOffsetDays." });
  }
  if (isSports && template.query.date && template.dateOffsetDays !== undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "Use either a fixed query.date or dateOffsetDays, not both." });
  }
  if (!isSports && template.dateOffsetDays !== undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "dateOffsetDays is only valid for Sports templates." });
  }
  if (isFixture) {
    const settings = normalizeFixtureSettings(template.fixtures!, template.metric.trim(), templateSource);
    if (!isSports) {
      context.addIssue({ code: "custom", path: ["fixtures"], message: "fixtures is only valid for Sports templates." });
    }
    if (!(templateSource in FIXTURE_SPORT_BY_SOURCE)) {
      context.addIssue({ code: "custom", path: ["sourceId"], message: "Match templates must use the football-data source (football) or the api-nba source (NBA)." });
    }
    if (templateSource === "football-data" && (template.fixtures!.competitions ?? []).length === 0) {
      context.addIssue({ code: "custom", path: ["fixtures", "competitions"], message: "Football match templates must list at least one competition." });
    }
    if (templateSource === "api-nba" && template.fixtures!.competitions !== undefined) {
      context.addIssue({ code: "custom", path: ["fixtures", "competitions"], message: "NBA templates cover every NBA game; omit competitions." });
    }
    if (template.dateOffsetDays !== undefined || template.query.date !== undefined) {
      context.addIssue({ code: "custom", path: ["fixtures"], message: "Football match templates take their dates from the matches; omit dateOffsetDays and query.date." });
    }
    if (template.targetMode === "percent_from_spot" || template.closeAtUtc !== undefined) {
      context.addIssue({ code: "custom", path: ["fixtures"], message: "Football match templates cannot use percent_from_spot or closeAtUtc." });
    }
    if (!template.question.includes("{{homeTeam}}") || !template.question.includes("{{awayTeam}}")) {
      context.addIssue({ code: "custom", path: ["question"], message: "A match question must include {{homeTeam}} and {{awayTeam}}." });
    }
    if (settings.resolveMinutesAfterKickoff <= settings.observeMinutesAfterKickoff) {
      context.addIssue({ code: "custom", path: ["fixtures", "resolveMinutesAfterKickoff"], message: "The resolution time must be after the observation time." });
    }
    if (settings.resolveMinutesAfterKickoff + settings.closeMinutesBeforeKickoff > SPORTS_MAX_RESOLUTION_DELAY_MINUTES) {
      context.addIssue({
        code: "custom",
        path: ["fixtures", "resolveMinutesAfterKickoff"],
        message: `A match market must resolve within ${SPORTS_MAX_RESOLUTION_DELAY_MINUTES} minutes of closing. Validators have only a 3-hour window after close.`,
      });
    }
  } else if (template.resolveAfterMinutes > template.closeAfterMinutes &&
      template.resolveAfterMinutes - template.closeAfterMinutes > MAX_RESOLUTION_DELAY_MINUTES) {
    context.addIssue({
      code: "custom",
      path: ["resolveAfterMinutes"],
      message: `resolveAfterMinutes must be at most ${MAX_RESOLUTION_DELAY_MINUTES} minutes after closeAfterMinutes. Validators have only a 3-hour window after close, and the API recommendation is prepared at the resolution time.`,
    });
  }
  if (template.targetMode === "percent_from_spot") {
    if (template.targetOffsetPercent === undefined) {
      context.addIssue({ code: "custom", path: ["targetOffsetPercent"], message: "targetOffsetPercent is required when targetMode is percent_from_spot." });
    }
    if (template.targetValue !== undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "Omit targetValue when targetMode is percent_from_spot; it is calculated from the live value." });
    }
    if (!supportsDynamicTarget(template)) {
      context.addIssue({ code: "custom", path: ["targetMode"], message: "percent_from_spot currently supports CoinGecko templates with query.coinId, DeFiLlama price, tvl or rwa_total_tvl templates, FRED templates with query.seriesId (without units), ExchangeRate-API templates with query.base and query.quote, and Asset Chain token templates with query.tokenAddress (transfers_24h or total_supply)." });
    }
    if (!template.question.includes(TARGET_PLACEHOLDER)) {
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
  } else {
    if (template.targetValue === undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "targetValue is required unless targetMode is percent_from_spot." });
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
    return metric === "rwa_total_tvl";
  }
  // The target is a percentage of the latest raw value, so a FRED unit transformation would mix scales.
  if (source === "fred") return typeof template.query.seriesId === "string" && template.query.units === undefined;
  if (source === "exchangerate") return typeof template.query.base === "string" && typeof template.query.quote === "string";
  if (source === "assetchain") return typeof template.query.tokenAddress === "string" && (metric === "transfers_24h" || metric === "total_supply");
  return false;
}

function isDynamicTemplate(template: Pick<GenerationTemplate, "targetMode">): boolean {
  return template.targetMode === "percent_from_spot";
}

type ResolvedTarget = { value: number; question: string; description: string };
/** observationAt defaults to the closing time; match markets read the result after the match instead. */
type MarketTimes = { closesAt: number; resolvesAt: number; observationAt?: number };

/**
 * When does a market generated now close and resolve? Without closeAtUtc the times are relative to now.
 * With closeAtUtc the market closes at that clock time today (UTC), and returns null when fewer than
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
  const closesAt = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), hours, minutes);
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
): MarketTimes {
  if (network !== "mainnet" || times.observationAt !== undefined) return times;
  return { ...times, observationAt: times.closesAt, closesAt: times.closesAt - cutoffMinutes * 60_000 };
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
  const fixtureDate = template.category === "Sports" ? String(query.date ?? "") : "";
  return {
    ...template,
    question: template.question.replaceAll("{{fixtureDate}}", fixtureDate),
    description: template.description.replaceAll("{{fixtureDate}}", fixtureDate),
    query: query as GenerationTemplate["query"],
  };
}

function buildProposalInput(template: GenerationTemplate, times: MarketTimes, target: ResolvedTarget) {
  return {
    question: target.question,
    description: target.description,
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
    },
  };
}

/** A made-up match, used only to check that a football template builds a valid market. */
const SAMPLE_MATCH: Pick<FootballMatch, "home" | "away" | "competitionName" | "kickoff"> = {
  home: { name: "Home FC", fullName: "Home FC", crest: null },
  away: { name: "Away FC", fullName: "Away FC", crest: null },
  competitionName: "Premier League",
  kickoff: "2026-01-01T15:00:00.000Z",
};

/** Parse the secret as untrusted configuration before any database writes occur. */
export function parseGenerationTemplates(raw: string): GenerationTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MARKET_GENERATION_TEMPLATES_JSON must contain valid JSON.");
  }
  const result = z.array(generationTemplateSchema).max(100).safeParse(parsed);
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
    if (count > 20) throw new Error(`A maximum of 20 templates is allowed for ${template.category} per rotation.`);
    if (ids.has(template.id)) throw new Error(`Duplicate market generation template ID: ${template.id}`);
    ids.add(template.id);
    // Dynamic templates are validated with a placeholder target; the real number is set at generation time.
    const validationTarget: ResolvedTarget = template.fixtures
      ? {
          value: template.targetValue ?? 0,
          question: fillMatchText(template.question, SAMPLE_MATCH),
          description: fillMatchText(template.description, SAMPLE_MATCH),
        }
      : isDynamicTemplate(template)
        ? { value: 1, question: applyTargetToText(template.question, 1), description: applyTargetToText(template.description, 1) }
        : { value: template.targetValue ?? 0, question: template.question, description: template.description };
    // Validation always uses relative times, so it passes at any hour of the day.
    const validationTimes: MarketTimes = template.fixtures
      ? resolveFixtureTimes(now + 24 * 3_600_000, normalizeFixtureSettings(template.fixtures, template.metric.trim(), template.sourceId))
      : {
          closesAt: now + template.closeAfterMinutes * 60_000,
          resolvesAt: now + template.resolveAfterMinutes * 60_000,
        };
    const validationTemplate: GenerationTemplate = template.fixtures
      ? { ...template, query: { ...template.query, matchId: 1, homeTeam: "Home FC", awayTeam: "Away FC" } as GenerationTemplate["query"] }
      : template;
    const proposal = marketProposalSchema.safeParse(buildProposalInput(validationTemplate, validationTimes, validationTarget));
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

export async function generateNextMarketCandidate(): Promise<{
  category: MarketProposalInput["category"];
  considered: number;
  inserted: number;
  duplicates: number;
  invalid: number;
  priceUnavailable: number;
  tooLate: number;
  fixturesUnavailable: number;
}> {
  const templates = readTemplates();
  const shortWindow = templates.filter((template) => !template.fixtures && template.closeAfterMinutes < MIN_REVIEWABLE_CLOSE_MINUTES);
  if (shortWindow.length > 0) {
    console.warn(
      `Templates closing in under ${MIN_REVIEWABLE_CLOSE_MINUTES} minutes may expire before they can be reviewed, approved and published: ` +
      shortWindow.map((template) => template.id).join(", "),
    );
  }
  const enabledCategories = [...new Set(templates.map((template) => template.category))];
  const { category, result } = await generateWithinNextCategory(async (category, client) => {
    const selected = templates.filter((template) => template.category === category);
    if (selected.length === 0) {
      throw new Error(`No approved generation templates are configured for ${category}.`);
    }
    const fixtureTemplates = selected.filter((template) => template.fixtures !== undefined);
    const standardTemplates = selected.filter((template) => template.fixtures === undefined);
    let inserted = 0, duplicates = 0, invalid = 0, priceUnavailable = 0, tooLate = 0, fixturesUnavailable = 0;
    const now = Date.now();

    // Work out each template's close and resolve times; a fixed daily close that is too close is skipped.
    const due: Array<{ template: GenerationTemplate; times: MarketTimes }> = [];
    for (const template of standardTemplates) {
      const times = resolveMarketTimes(template, now);
      if (!times) {
        tooLate++;
        continue;
      }
      due.push({ template, times: withStakingCutoff(times) });
    }

    // A price-relative template that already has a live candidate needs no price lookup.
    // Checking first means the retries scheduled through the morning cost nothing once the day's batch exists.
    const hashByTemplate = new Map<string, string>();
    for (const { template } of due) {
      if (!isDynamicTemplate(template)) continue;
      hashByTemplate.set(template.id, createDynamicCandidateHash({
        category: template.category,
        dynamicKey: dynamicKeyFor(template),
        closeAfterMinutes: template.closeAfterMinutes,
        resolveAfterMinutes: template.resolveAfterMinutes,
      }));
    }
    const activeHashes = await findActiveCandidateHashes([...hashByTemplate.values()], client);
    const pending = due.filter(({ template }) => {
      const hash = hashByTemplate.get(template.id);
      if (hash !== undefined && activeHashes.has(hash)) {
        duplicates++;
        return false;
      }
      return true;
    });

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
            const value = kind === "market_cap" ? row.marketCap : kind === "total_volume" ? row.totalVolume : row.currentPrice;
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
    const defillamaTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "defillama");
    if (defillamaTemplates.length > 0) {
      try {
        const spots = await fetchDefiLlamaSpots(defillamaTemplates.map((template) => ({
          id: template.id,
          metric: template.metric.trim(),
          chain: typeof template.query.chain === "string" ? template.query.chain : undefined,
          tokenAddress: typeof template.query.tokenAddress === "string" ? template.query.tokenAddress : undefined,
          protocol: typeof template.query.protocol === "string" ? template.query.protocol : undefined,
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
        })));
        for (const [id, value] of spots) spotByTemplate.set(id, value);
      } catch (error) {
        console.error(
          "Could not read current FRED values; FRED price-relative templates are skipped this run:",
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
    const assetChainTemplates = dynamicTemplates.filter((template) => template.sourceId.trim().toLowerCase() === "assetchain");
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

    for (const { template, times } of pending) {
      let target: ResolvedTarget = { value: template.targetValue ?? 0, question: template.question, description: template.description };
      let proposalTemplate: GenerationTemplate = template;
      if (isDynamicTemplate(template)) {
        const spot = spotByTemplate.get(template.id);
        if (spot === undefined) {
          priceUnavailable++;
          continue;
        }
        try {
          const value = computeDynamicTarget(spot, template.targetOffsetPercent ?? 0, template.targetRounding);
          target = {
            value,
            question: applyTargetToText(template.question, value),
            description: applyTargetToText(template.description, value),
          };
        } catch {
          invalid++;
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
      const proposal = marketProposalSchema.safeParse(buildProposalInput(proposalTemplate, times, target));
      if (!proposal.success) {
        invalid++;
        continue;
      }
      // Price-relative markets change their wording with the price, so their identity is the
      // template definition. Otherwise every price move would look like a brand new candidate.
      const saved = await saveMarketCandidate({
        templateId: template.id,
        proposal: proposal.data,
        closeAfterMinutes: template.closeAfterMinutes,
        resolveAfterMinutes: template.resolveAfterMinutes,
        ...(isDynamicTemplate(template) ? { dynamicKey: dynamicKeyFor(template) } : {}),
      }, client);
      if (saved.inserted) inserted++; else duplicates++;
    }

    // Match templates: one market per featured upcoming football match or NBA game. Each UTC start day has
    // its own quota (maxPerDay), so a busy day cannot use up the next day's slots. Football only takes
    // matches with big clubs; NBA covers every game unless the template asks for big teams. Templates asking
    // for the same competitions (football) or the same look-ahead (NBA) share their requests.
    const matchCache = new Map<string, FootballMatch[] | null>();
    const gameCache = new Map<string, NbaGame[] | null>();
    for (const template of fixtureTemplates) {
      const isNba = template.sourceId.trim().toLowerCase() === "api-nba";
      const settings = normalizeFixtureSettings(template.fixtures!, template.metric.trim(), template.sourceId);
      const active = await findActiveMatches(template.id, client);
      const existingPerDay = new Map<string, number>();
      for (const closesAt of active.values()) {
        const kickoff = Date.parse(closesAt) + settings.closeMinutesBeforeKickoff * 60_000;
        const day = utcDayKey(kickoff);
        existingPerDay.set(day, (existingPerDay.get(day) ?? 0) + 1);
      }
      let picks: Array<FootballMatch | NbaGame>;
      if (isNba) {
        let games = gameCache.get(String(settings.lookaheadHours));
        if (games === undefined) {
          games = await loadNbaGames(now, settings.lookaheadHours);
          gameCache.set(String(settings.lookaheadHours), games);
        }
        if (games === null) {
          fixturesUnavailable++;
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
        const cacheKey = `${[...settings.competitions].sort().join(",")}|${settings.lookaheadHours}`;
        let matches = matchCache.get(cacheKey);
        if (matches === undefined) {
          try {
            const dateFrom = new Date(now).toISOString().slice(0, 10);
            const dateTo = new Date(now + settings.lookaheadHours * 3_600_000).toISOString().slice(0, 10);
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
          fixturesUnavailable++;
          continue;
        }
        picks = selectFeaturedMatches(matches, {
          now,
          minLeadMinutes: settings.minLeadHours * 60,
          lookaheadHours: settings.lookaheadHours,
          perDay: settings.maxPerDay,
          existingPerDay,
          minBigClubs: settings.minBigClubs,
          excludeIds: new Set(active.keys()),
        });
      }
      for (const match of picks) {
        const times = resolveFixtureTimes(Date.parse(match.kickoff), settings);
        const matchQuery = {
          ...template.query,
          matchId: match.id,
          homeTeam: match.home.name.slice(0, 80),
          awayTeam: match.away.name.slice(0, 80),
          ...(match.home.crest ? { homeCrest: match.home.crest } : {}),
          ...(match.away.crest ? { awayCrest: match.away.crest } : {}),
          ...(match.competitionName ? { competition: match.competitionName.slice(0, 80) } : {}),
        } as GenerationTemplate["query"];
        const target: ResolvedTarget = {
          value: template.targetValue ?? 0,
          question: fillMatchText(template.question, match),
          description: fillMatchText(template.description, match),
        };
        const proposal = marketProposalSchema.safeParse(buildProposalInput({ ...template, query: matchQuery }, times, target));
        if (!proposal.success) {
          invalid++;
          continue;
        }
        const saved = await saveMarketCandidate({
          templateId: template.id,
          proposal: proposal.data,
          closeAfterMinutes: template.closeAfterMinutes,
          resolveAfterMinutes: template.resolveAfterMinutes,
        }, client);
        if (saved.inserted) inserted++; else duplicates++;
      }
    }

    return { considered: selected.length, inserted, duplicates, invalid, priceUnavailable, tooLate, fixturesUnavailable };
  }, enabledCategories);

  return { category, ...result };
}
