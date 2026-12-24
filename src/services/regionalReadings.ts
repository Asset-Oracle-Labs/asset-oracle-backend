import { getMarketProposal } from "./marketStore.js";
import {
  addDays, firmsCount, firmsMapKey, openMeteoDayEvidence, openMeteoRainChance, usgsCount, wikipediaViews,
  OPEN_METEO_KINDS, OPEN_METEO_KIND_METRIC, type OpenMeteoKind,
} from "./regionalProviders.js";

/**
 * Regional cards (owner-approved samples, 5 Dec 2026): the latest reading for a Regional market, shown against its
 * line on the card. Display only: markets still settle from evidence collected after they close.
 */
export type RegionalReading = {
  value: number | null;
  line: number;
  comparison: string;
  /** Rain: forecast chance in percent. */
  chance?: number | null;
  /** Quakes and fires: the window's last day; used for "days left". */
  endDate?: string;
  /** Wikipedia head-to-head. */
  article?: string;
  versusArticle?: string;
  versusValue?: number | null;
  readAt: string;
};

// An hour (was 20 minutes): the site's readings used up Open-Meteo's free daily allowance (owner, 24 Dec 2026).
const TTL_MS = 60 * 60_000;
const cache = new Map<string, { at: number; reading: Promise<RegionalReading | null> }>();

function today(nowMs: number): string { return new Date(nowMs).toISOString().slice(0, 10); }
function minDay(a: string, b: string): string { return a < b ? a : b; }

async function viewsUpTo(article: string, start: string, end: string, nowMs: number): Promise<number | null> {
  // Page views are published about a day late: try yesterday, then the day before.
  for (const back of [1, 2]) {
    const last = minDay(end, addDays(today(nowMs), -back));
    if (last < start) return null;
    try { return (await wikipediaViews(article, start, last)).data.views; } catch { /* not published yet */ }
  }
  return null;
}

export async function readRegional(market: { category?: string; resolutionRule: { sourceId: string; query?: Record<string, unknown> | null; comparison: string; targetValue: number } }, nowMs = Date.now()): Promise<RegionalReading | null> {
  const rule = market.resolutionRule;
  const query = (rule.query ?? {}) as Record<string, unknown>;
  const source = rule.sourceId.trim().toLowerCase();
  const base = { line: rule.targetValue, comparison: rule.comparison, readAt: new Date(nowMs).toISOString() };
  const start = String(query.startDate ?? "");
  const end = String(query.endDate ?? start);
  if (source === "open-meteo" && (OPEN_METEO_KINDS as readonly string[]).includes(String(query.kind))) {
    const kind = query.kind as OpenMeteoKind;
    const lat = Number(query.latitude), lon = Number(query.longitude);
    const field = OPEN_METEO_KIND_METRIC[kind].split(".")[1];
    const value = await openMeteoDayEvidence(kind, lat, lon, start)
      .then((result) => Number(((result.data as { daily?: Record<string, unknown[]> }).daily?.[field] ?? [])[0]))
      .catch(() => NaN);
    const chance = kind === "precipitation" ? await openMeteoRainChance(lat, lon, start).catch(() => null) : undefined;
    return { ...base, value: Number.isFinite(value) ? value : null, ...(chance !== undefined ? { chance } : {}) };
  }
  if (source === "usgs") {
    const last = minDay(end, today(nowMs));
    if (last < start) return { ...base, value: 0, endDate: end };
    const bboxKeys = ["minLatitude", "maxLatitude", "minLongitude", "maxLongitude"] as const;
    const bbox = bboxKeys.every((key) => typeof query[key] === "number")
      ? { minLatitude: query.minLatitude as number, maxLatitude: query.maxLatitude as number, minLongitude: query.minLongitude as number, maxLongitude: query.maxLongitude as number }
      : undefined;
    const count = await usgsCount(start, last, Number(query.minMagnitude), bbox).then((result) => result.data.count).catch(() => null);
    return { ...base, value: count, endDate: end };
  }
  if (source === "nasa-firms") {
    if (!firmsMapKey()) return { ...base, value: null, endDate: end };
    const last = minDay(end, today(nowMs));
    if (last < start) return { ...base, value: 0, endDate: end };
    const days = Math.min(10, Math.round((Date.parse(last) - Date.parse(start)) / 86_400_000) + 1);
    const count = await firmsCount(String(query.country), start, days).then((result) => result.data.count).catch(() => null);
    return { ...base, value: count, endDate: end };
  }
  if (source === "wikipedia") {
    const article = String(query.article ?? "");
    const versusArticle = typeof query.versusArticle === "string" ? query.versusArticle : undefined;
    const value = await viewsUpTo(article, start, end, nowMs);
    const versusValue = versusArticle ? await viewsUpTo(versusArticle, start, end, nowMs) : undefined;
    return { ...base, value, article, ...(versusArticle ? { versusArticle, versusValue } : {}) };
  }
  return null;
}

/** Cached for 20 minutes per market, so a busy page never floods the data providers. */
export function regionalReading(marketId: string, nowMs = Date.now()): Promise<RegionalReading | null> {
  const hit = cache.get(marketId);
  if (hit && nowMs - hit.at < TTL_MS) return hit.reading;
  const reading = getMarketProposal(marketId)
    .then((market) => market && market.category === "Regional" ? readRegional(market as Parameters<typeof readRegional>[0], nowMs) : null)
    .catch(() => null);
  cache.set(marketId, { at: nowMs, reading });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return reading;
}
