/**
 * Optional daily quota on generated markets, per market group (MARKET_GENERATION_DAILY_PER_GROUP, e.g. 4).
 * Unset or 0: no quota (every template generates as before).
 *
 * Groups follow the site's tabs: Digital Assets splits into major coins, stablecoins and regional tokens; Sports into
 * football, basketball, NFL and tennis; RWA, Economics and Regional are one group each. Ten groups × 4 = at most 40 new
 * markets a day. A quiet group (no games, no release due) simply makes fewer.
 *
 * Fairness inside a group:
 * - the group's templates are rotated by day, so a different part of the list goes first each day and every template
 *   gets its turn over a few days;
 * - one template may use at most its share of the group's quota (4 over 3 football templates → at most 2 each), so a
 *   template with many matches (football home win) cannot take every slot.
 *
 * Days are Lagos days (UTC+1), matching the generator's 06:00–08:30 Lagos run times. Nothing already generated is removed.
 */

export type QuotaTemplate = {
  id: string;
  category: string;
  sourceId: string;
  sport?: string | null;
  query?: Record<string, unknown> | null;
};

export type GroupQuota = {
  /** Every template id in the same group (counted together against groupLimit). */
  groupTemplateIds: string[];
  groupLimit: number;
  /** The most one template may add in a day. */
  templateLimit: number;
};

/** Same lists as the site's Digital Assets tabs (src/utils/marketGroups.ts in the frontend). */
const STABLECOIN_IDS = new Set([
  "tether", "usd-coin", "dai", "ethena-usde", "compliant-naira", "zarp-stablecoin", "celo-kenyan-shilling", "cghs",
]);
const REGIONAL_COIN_IDS = new Set([
  "phoenix-token-2", "wiki-cat", "ocicat-token", "water-rabbit", "giant-token", "crepe-2", "tartswap", "xend-finance",
]);

const SPORT_BY_SOURCE: Record<string, string> = {
  "football-data": "football",
  "api-football": "football",
  "api-nba": "basketball",
  "api-american-football": "american-football",
  "livetennisapi": "tennis",
  "api-mma": "mma",
  "api-rugby": "rugby",
  "cricketdata": "cricket",
  "jolpica-f1": "formula-1",
  "highlightly-soccer": "football",
  "highlightly-nhl": "hockey",
  "highlightly-ncaab": "basketball",
};

export function dailyPerGroupLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const value = Math.floor(Number(env.MARKET_GENERATION_DAILY_PER_GROUP));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** The quota group a template belongs to, e.g. "Digital Assets:stablecoin", "Sports:tennis", "RWA". */
export function quotaGroupOf(template: QuotaTemplate): string {
  const source = template.sourceId.trim().toLowerCase();
  if (template.category === "Digital Assets") {
    if (source === "dexscreener" || source === "assetchain" || source === "assetclaw" || source === "assetchain-network") return "Digital Assets:regional";
    // CoinMarketCap's crypto market figures (owner, 28 Dec 2026): Fear and Greed, Altcoin Season, the market's value.
    if (source === "coinmarketcap") return "Digital Assets:market";
    const coinId = typeof template.query?.coinId === "string" ? template.query.coinId.trim().toLowerCase() : "";
    if (REGIONAL_COIN_IDS.has(coinId)) return "Digital Assets:regional";
    if (STABLECOIN_IDS.has(coinId)) return "Digital Assets:stablecoin";
    return "Digital Assets:major";
  }
  if (template.category === "Sports") {
    const sport = (template.sport ?? "").trim().toLowerCase() || SPORT_BY_SOURCE[source] || "other";
    return `Sports:${sport}`;
  }
  if (source === "open-meteo") return `${template.category}:weather`;
  return template.category;
}

/** Days since 1970-01-01 in Lagos time (UTC+1, no daylight saving). */
export function lagosDayIndex(nowMs: number = Date.now()): number {
  return Math.floor((nowMs + 3_600_000) / 86_400_000);
}

/**
 * Rotates each group's templates by day: the group starts `day × perGroup` places further along its list (wrapping),
 * so consecutive days use consecutive slices. Groups keep their original order relative to each other.
 */
export function rotateTemplatesForDay<T extends QuotaTemplate>(templates: readonly T[], day: number, perGroup: number): T[] {
  const groups = new Map<string, T[]>();
  for (const template of templates) {
    const key = quotaGroupOf(template);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(template);
  }
  const rotated: T[] = [];
  for (const list of groups.values()) {
    const start = ((day * perGroup) % list.length + list.length) % list.length;
    rotated.push(...list.slice(start), ...list.slice(0, start));
  }
  return rotated;
}

/** The quota for one template, given every template in its category. */
export function groupQuotaFor(templateId: string, templates: readonly QuotaTemplate[], perGroup: number): GroupQuota | undefined {
  const template = templates.find((item) => item.id === templateId);
  if (!template) return undefined;
  const key = quotaGroupOf(template);
  const groupTemplateIds = templates.filter((item) => quotaGroupOf(item) === key).map((item) => item.id);
  return {
    groupTemplateIds,
    groupLimit: perGroup,
    templateLimit: Math.max(1, Math.ceil(perGroup / groupTemplateIds.length)),
  };
}

/** SQL for "created today, Lagos time" on market_generation_candidates.created_at. */
export const CREATED_TODAY_LAGOS_SQL =
  "created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')";

/**
 * Milestone 3 (owner's decision, 4 December 2026): at most MARKET_GENERATION_DAILY_PER_CATEGORY new *daily* markets per
 * category each Lagos day when the setting is a number (unset or "0": no limit). Only daily markets share it: sports, weekly, monthly
 * and yearly markets, and markets on official releases, open on their own calendar and never wait for a slot.
 *
 * Inside a category:
 * - SHALOM and WNT (alwaysGenerate) always open, one question each per day (the direction alternates by day), and use
 *   their slots first;
 * - the other slots rotate through the category's assets, one question per asset per day (Bitcoin gets "above" or
 *   "below", never both), so every asset gets its turn.
 */
// Owner, 14 December 2026: no limit unless the setting asks for one, so every configured market opens.
export const DEFAULT_DAILY_PER_CATEGORY: number | null = null;

export function dailyPerCategoryLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.MARKET_GENERATION_DAILY_PER_CATEGORY?.trim();
  if (raw === undefined || raw === "") return DEFAULT_DAILY_PER_CATEGORY;
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) && value > 0 ? Math.min(value, 100) : null;
}

export type PlanTemplate = QuotaTemplate & {
  closeAfterMinutes: number;
  comparison?: string;
  alwaysGenerate?: boolean;
  window?: string;
  release?: unknown;
  fixtures?: unknown;
  closeAtUtc?: string;
  metric?: string;
  targetMode?: string;
  targetOffsetPercent?: number;
  stakingCutoffMinutes?: number;
};

/**
 * Owner, 14 December 2026: markets must not contradict. Two longer markets (a week or more) on the same figure, period
 * and line, one asking ABOVE and one BELOW the value now (e.g. "USDY's yield higher in 7 days?" and "lower in 7
 * days?"), are exact opposites. They share this key; any other template gets null. Lines apart (+5% and -5%) and
 * range ladders are not opposites, since both can be "no".
 */
export function oppositeKeyOf(template: PlanTemplate): string | null {
  if (isDailyTemplate(template) || template.window !== undefined || template.release !== undefined || template.fixtures !== undefined) return null;
  if ((template.targetOffsetPercent ?? 0) !== 0) return null;
  const comparison = String(template.comparison ?? "").toUpperCase();
  if (comparison !== "ABOVE" && comparison !== "BELOW") return null;
  return [template.category, template.sourceId.trim().toLowerCase(), JSON.stringify(template.query ?? {}), template.metric ?? "",
    template.closeAfterMinutes, template.targetMode ?? ""].join("~");
}

/** Pure: each template's exact opposites in the list (see oppositeKeyOf), by id. Templates with none are left out. */
export function oppositeTwins<T extends PlanTemplate>(templates: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const template of templates) {
    const key = oppositeKeyOf(template);
    if (key === null) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(template);
  }
  const twins = new Map<string, T[]>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const template of group) twins.set(template.id, group.filter((other) => other.id !== template.id));
  }
  return twins;
}

/** True for a market that opens and closes within a day (the ones the daily limit applies to). */
export function isDailyTemplate(template: PlanTemplate): boolean {
  // Staking open for a day at most (a 24-hour figure is read a day after staking closes, and still counts as daily).
  return template.category !== "Sports" && template.window === undefined && template.release === undefined
    && template.fixtures === undefined && template.closeAfterMinutes - (template.stakingCutoffMinutes ?? 0) <= 1440;
}

/** What a market is about, so one asset gets one question a day. */
export function assetKeyOf(template: QuotaTemplate & { metric?: string }): string {
  const q = template.query ?? {};
  const pick = (key: string) => (typeof q[key] === "string" || typeof q[key] === "number" ? String(q[key]).toLowerCase() : "");
  const source = template.sourceId.trim().toLowerCase();
  if (source === "open-meteo") return `${source}:${pick("kind") || template.metric || ""}:${pick("latitude")},${pick("longitude")}`;
  const asset = pick("coinId") || pick("tokenAddress") || (pick("base") && `${pick("base")}/${pick("quote")}`)
    || pick("fundSymbol") || pick("protocol") || pick("seriesId") || pick("rwaSlug") || pick("cmcSlug");
  return asset ? `${source}:${asset}:${template.metric ?? ""}` : `${source}:${template.id}`;
}

/**
 * Pure: the order the day's daily templates are tried in, per category. The first `perCategory` that actually open
 * are the day's markets; the rest are back-ups when a value cannot be read (the saving step counts what opened).
 * Non-daily templates are returned unchanged, after the daily ones.
 */
/** planDailyTemplates with no daily limit: every asset still gets one question a day, so opposites never open together. */
export const UNLIMITED_PER_CATEGORY = 10_000;

export function planDailyTemplates<T extends PlanTemplate>(templates: readonly T[], day: number, perCategory: number): T[] {
  const daily = templates.filter(isDailyTemplate);
  const rest = templates.filter((template) => !isDailyTemplate(template));
  const pickOne = (list: T[]) => {
    // Alternate the direction by day: ABOVE (or the first) on even days, the next one on odd days.
    const sorted = [...list].sort((a, b) => String(a.comparison ?? "").localeCompare(String(b.comparison ?? "")) || a.id.localeCompare(b.id));
    return sorted[((day % sorted.length) + sorted.length) % sorted.length];
  };
  const byAsset = (list: T[]) => {
    const groups = new Map<string, T[]>();
    for (const template of list) {
      const key = assetKeyOf(template as QuotaTemplate & { metric?: string });
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(template);
    }
    return [...groups.values()];
  };
  const always = byAsset(daily.filter((template) => template.alwaysGenerate)).map(pickOne);
  const assets = byAsset(daily.filter((template) => !template.alwaysGenerate));
  const out: T[] = [...always];
  if (assets.length > 0) {
    const start = ((day * Math.max(1, perCategory)) % assets.length + assets.length) % assets.length;
    const rotated = [...assets.slice(start), ...assets.slice(0, start)];
    out.push(...rotated.map(pickOne));
  }
  // Longer markets that are exact opposites: only the day's pick is tried (the generator also skips it while its
  // opposite is still open), so "higher in 7 days" and "lower in 7 days" never run together.
  const seen = new Set<string>();
  const restPlanned: T[] = [];
  for (const template of rest) {
    const key = oppositeKeyOf(template);
    if (key === null) { restPlanned.push(template); continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    restPlanned.push(pickOne(rest.filter((other) => oppositeKeyOf(other) === key)));
  }
  return [...out, ...restPlanned];
}

/** Today's quota for a daily template: its whole category's daily templates count together, one market each. */
export function categoryQuotaFor(templateId: string, dailyTemplates: readonly QuotaTemplate[], perCategory: number): GroupQuota | undefined {
  if (!dailyTemplates.some((template) => template.id === templateId)) return undefined;
  return { groupTemplateIds: dailyTemplates.map((template) => template.id), groupLimit: perCategory, templateLimit: 1 };
}
