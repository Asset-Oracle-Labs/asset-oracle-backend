import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * AfriFlux (owner-approved, 8 Dec 2026): stablecoin money flows for African apps and exchanges, from
 * GET /v1/venues/{slug}/flows?grain=daily (1 credit a call). "inflow_usd" is money customers deposited, in US dollars;
 * "wallets" is the wallets that deposited.
 * Weekly only (owner, 14 Dec 2026): the free credits have to last about 3 months, so the markets are weekly, one app's
 * week against its own week before or two apps' weeks against each other, and every read is kept to a minimum: one
 * call per app to open a market, one per app to settle it, and a failed or unfinished read is not repeated for a while.
 * Nothing is hard-coded: a product is found by its name in AfriFlux's venue list (a free call).
 * A period settles only once AfriFlux marks every day in it complete; until then the reading throws and is retried.
 * The key (AFRIFLUX_API_KEY) goes in a header and never appears in a stored source link.
 */

const BASE_URL = "https://api.afriflux.xyz/v1";
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 2_000_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LINE_DAYS = 7;
const VENUE_LIST_TTL_MS = 6 * 3600_000;

export const AFRIFLUX_METRICS = ["inflow_usd", "wallets"] as const;
export type AfrifluxMetric = typeof AFRIFLUX_METRICS[number];

export type AfrifluxPoint = { period: string; complete: boolean; inflow_usd: number | null; wallets: number | null };

export function afrifluxKey(env: NodeJS.ProcessEnv = process.env): string {
  return env.AFRIFLUX_API_KEY?.trim() ?? "";
}

async function afrifluxGet(path: string, params: Record<string, string> = {}): Promise<{ text: string; sourceUrl: string; retrievedAt: string }> {
  const key = afrifluxKey();
  if (!key) throw new Error("AFRIFLUX_API_KEY is not set.");
  const url = new URL(`${BASE_URL}${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(url, { headers: { accept: "application/json", authorization: `Bearer ${key}` }, signal: controller.signal });
      // AfriFlux asks clients to retry a rate-limited call after a second.
      if (response.status === 429 && attempt === 0) { await new Promise((resolve) => setTimeout(resolve, 1_100)); continue; }
      if (!response.ok) throw new Error(`AfriFlux returned HTTP ${response.status}.`);
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error("AfriFlux response exceeded the size limit.");
      return { text, sourceUrl: url.toString(), retrievedAt: new Date().toISOString() };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new Error("AfriFlux request timed out.");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("AfriFlux rate limit: try again later.");
}

/** Pure: "Paj Cash" and "paj-cash" match; spaces, dots and case are ignored. */
export function normalizeVenueName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Pure: the venue list from /v1/reference/venues, wherever the array sits in the response. */
export function parseVenueList(body: unknown): Array<{ slug: string; name: string }> {
  const seen: Array<{ slug: string; name: string }> = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && typeof (item as { slug?: unknown }).slug === "string") {
          const entry = item as { slug: string; name?: unknown };
          seen.push({ slug: entry.slug, name: typeof entry.name === "string" ? entry.name : entry.slug });
        } else visit(item, depth + 1);
      }
      return;
    }
    for (const child of Object.values(value as Record<string, unknown>)) visit(child, depth + 1);
  };
  visit(body, 0);
  return seen;
}

/** Pure: the slug for a product name (or slug), or null when AfriFlux does not track it. */
export function findVenueSlug(venues: ReadonlyArray<{ slug: string; name: string }>, wanted: string): string | null {
  const target = normalizeVenueName(wanted);
  if (!target) return null;
  return venues.find((venue) => normalizeVenueName(venue.name) === target || normalizeVenueName(venue.slug) === target)?.slug ?? null;
}

let venueCache: { at: number; list: Promise<Array<{ slug: string; name: string }>> } | null = null;

export async function afrifluxVenueSlug(name: string, nowMs = Date.now()): Promise<string | null> {
  if (!venueCache || nowMs - venueCache.at > VENUE_LIST_TTL_MS) {
    const list = afrifluxGet("/reference/venues").then((fetched) => parseVenueList(JSON.parse(fetched.text)));
    venueCache = { at: nowMs, list };
    list.catch(() => { venueCache = null; });
  }
  return findVenueSlug(await venueCache.list, name);
}

/** Pure: the daily points of a flows response. */
export function parseFlowPoints(body: unknown): AfrifluxPoint[] {
  const data = (body as { data?: { points?: unknown } } | null)?.data;
  const points = Array.isArray(data?.points) ? data!.points as unknown[] : [];
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return points.flatMap((raw) => {
    const point = raw as Record<string, unknown>;
    if (!point || typeof point.period !== "string" || !DAY.test(point.period.slice(0, 10))) return [];
    return [{ period: point.period.slice(0, 10), complete: point.complete === true, inflow_usd: number(point.inflow_usd), wallets: number(point.wallets) }];
  });
}

type FlowsRead = { fetched: { text: string; sourceUrl: string; retrievedAt: string }; points: AfrifluxPoint[] };

/** A finished read is reused this long (inside the 15-minute limit on evidence age), so a settlement and its check share one call. */
const FINISHED_READ_REUSE_MS = 10 * 60_000;
/** An unfinished period or a failed call is not asked for again before this, so a late day costs a few credits, not dozens. */
const RETRY_AFTER_MS = 30 * 60_000;
const flowsReads = new Map<string, { until: number; read: Promise<FlowsRead> }>();

/** Pure: every day from `from` to `to`, inclusive. */
export function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to && days.length < 400; day = addDays(day, 1)) days.push(day);
  return days;
}

/** Pure: true when AfriFlux has a complete figure for every day from `from` to `to`. */
export function allDaysComplete(points: readonly AfrifluxPoint[], from: string, to: string): boolean {
  return daysBetween(from, to).every((day) => points.some((point) => point.period === day && point.complete));
}

/** Daily flows for one app over a few days. Each call costs a credit, so a read is shared and a failure is not repeated at once. */
async function dailyFlows(slug: string, from: string, to: string, nowMs = Date.now()): Promise<FlowsRead> {
  if (!/^[a-z0-9-]{1,60}$/.test(slug)) throw new Error("Invalid AfriFlux venue slug.");
  if (!DAY.test(from) || !DAY.test(to)) throw new Error("Invalid AfriFlux date.");
  for (const [key, entry] of flowsReads) if (entry.until <= nowMs) flowsReads.delete(key);
  const key = `${slug}|${from}|${to}`;
  const cached = flowsReads.get(key);
  if (cached) return cached.read;
  const read = afrifluxGet(`/venues/${slug}/flows`, { grain: "daily", from, to })
    .then((fetched) => ({ fetched, points: parseFlowPoints(JSON.parse(fetched.text)) }));
  const entry = { until: nowMs + RETRY_AFTER_MS, read };
  flowsReads.set(key, entry);
  read.then(
    (result) => { if (allDaysComplete(result.points, from, to)) entry.until = nowMs + FINISHED_READ_REUSE_MS; },
    () => undefined,
  );
  return read;
}

/** Test hook: forget every shared read. */
export function clearAfrifluxReads(): void {
  flowsReads.clear();
  venueCache = null;
}

function addDays(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
}

/** Pure: a clean line. Dollars to 3 significant figures (e.g. $512,000), wallets to a whole number. */
export function roundLine(metric: AfrifluxMetric, value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (metric === "wallets") return Math.max(1, Math.round(value));
  const step = 10 ** Math.max(0, Math.floor(Math.log10(value)) - 2);
  return Math.round(value / step) * step;
}

/**
 * Pure: the line from the last `days` complete days before `beforeDay`: their average, moved by `offsetPercent`
 * (+5 = 5% above the average), then rounded. Null with fewer than 5 complete days or no activity.
 */
export function lineFromPoints(points: readonly AfrifluxPoint[], metric: AfrifluxMetric, beforeDay: string, offsetPercent = 0, days = LINE_DAYS): number | null {
  const values = points
    .filter((point) => point.complete && point.period < beforeDay && typeof point[metric] === "number")
    .sort((a, b) => (a.period < b.period ? 1 : -1))
    .slice(0, days)
    .map((point) => point[metric] as number);
  if (values.length < Math.min(5, days)) return null;
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  const line = roundLine(metric, average * (1 + offsetPercent / 100));
  return line > 0 ? line : null;
}

/**
 * Deep audit D1 (12 Dec 2026): a small product's daily figure can be moved by one player depositing their own money,
 * or depositing from many wallets, for little more than gas. So the bot makes no market on a product whose recent
 * days fall below these sizes (US dollars of money in a day, and depositing wallets a day). The owner can change them
 * with AFRIFLUX_MIN_DAILY_INFLOW_USD and AFRIFLUX_MIN_DAILY_WALLETS.
 */
export const DEFAULT_MIN_DAILY_INFLOW_USD = 100_000;
export const DEFAULT_MIN_DAILY_WALLETS = 200;

export function afrifluxMinimumSize(env: NodeJS.ProcessEnv = process.env): { inflowUsd: number; wallets: number } {
  const read = (value: string | undefined, fallback: number) => {
    const parsed = Number(value?.trim());
    return value?.trim() && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    inflowUsd: read(env.AFRIFLUX_MIN_DAILY_INFLOW_USD, DEFAULT_MIN_DAILY_INFLOW_USD),
    wallets: read(env.AFRIFLUX_MIN_DAILY_WALLETS, DEFAULT_MIN_DAILY_WALLETS),
  };
}

/**
 * Pure: whether the product is big enough for a market: its average money in and its average depositing wallets over
 * the last 7 complete days must both reach the minimums, whichever figure the market is about, since a small product
 * is easy to move on either.
 */
export function bigEnoughForMarket(points: readonly AfrifluxPoint[], beforeDay: string, minimum: { inflowUsd: number; wallets: number }, days = LINE_DAYS): boolean {
  const inflow = lineFromPoints(points, "inflow_usd", beforeDay, 0, days);
  const wallets = lineFromPoints(points, "wallets", beforeDay, 0, days);
  return inflow !== null && wallets !== null && inflow >= minimum.inflowUsd && wallets >= minimum.wallets;
}

/** Pure: the total of `metric` from `from` to `to`, or null unless AfriFlux has a complete figure for every one of those days. */
export function periodTotal(points: readonly AfrifluxPoint[], metric: "inflow_usd", from: string, to: string): number | null {
  if (!allDaysComplete(points, from, to)) return null;
  let total = 0;
  for (const day of daysBetween(from, to)) {
    const value = points.find((point) => point.period === day)?.[metric];
    if (typeof value !== "number") return null;
    total += value;
  }
  return total;
}

/**
 * Pure: the last day AfriFlux has published by `nowMs` for a week opening on `startDate`. AfriFlux finishes a day at
 * about 05:36 UTC the next morning, and the generator also runs at 05:00 and 05:30 UTC, so before 06:00 UTC the week
 * used ends the day before yesterday. Reading an unfinished day would spend a credit for nothing.
 */
export function lastPublishedDay(startDate: string, nowMs: number): string {
  return nowMs >= Date.parse(`${startDate}T06:00:00Z`) ? addDays(startDate, -1) : addDays(startDate, -2);
}

/** A size check that failed is not paid for again in the same run (the next try would get the same answer). */
const SIZE_FAIL_MEMORY_MS = 20 * 3600_000;
const failedSizeChecks = new Map<string, number>();

type WeekBefore = { slug: string; ok: boolean; total: number | null };

/**
 * One app's 7 complete days before `startDate` (one credit): whether it is big enough for a market (deep audit D1:
 * averages of at least AFRIFLUX_MIN_DAILY_INFLOW_USD a day and AFRIFLUX_MIN_DAILY_WALLETS wallets a day) and its total
 * money in. The log says plainly which it was: too few finished days, or too small.
 */
async function weekBefore(venue: string, startDate: string, env: NodeJS.ProcessEnv, nowMs: number): Promise<WeekBefore | null> {
  const slug = await afrifluxVenueSlug(venue);
  if (!slug) {
    console.log(`AfriFlux: ${venue} is not in AfriFlux's venue list; no market this run.`);
    return null;
  }
  const memoKey = `${slug}|${startDate}`;
  const failedAt = failedSizeChecks.get(memoKey);
  if (failedAt !== undefined && nowMs - failedAt < SIZE_FAIL_MEMORY_MS) return { slug, ok: false, total: null };
  const to = lastPublishedDay(startDate, nowMs);
  const from = addDays(to, -(LINE_DAYS - 1));
  const { points } = await dailyFlows(slug, from, to, nowMs);
  const total = periodTotal(points, "inflow_usd", from, to);
  if (total === null) {
    console.log(`AfriFlux: ${venue} has no complete figures for all of ${from} to ${to} yet; no market this run.`);
    failedSizeChecks.set(memoKey, nowMs);
    return { slug, ok: false, total: null };
  }
  if (!bigEnoughForMarket(points, addDays(to, 1), afrifluxMinimumSize(env))) {
    console.log(`AfriFlux: ${venue} is below the minimum size for a market (deep audit D1); no market this run.`);
    failedSizeChecks.set(memoKey, nowMs);
    return { slug, ok: false, total };
  }
  return { slug, ok: true, total };
}

/**
 * The line of a weekly market on one app (opening `startDate`): its own money in over the latest 7 published days,
 * moved by `offsetPercent`, then rounded. Null when the app is too small or AfriFlux has not finished those days.
 */
export async function afrifluxWeekLine(venue: string, startDate: string, offsetPercent = 0, env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): Promise<number | null> {
  const before = await weekBefore(venue, startDate, env, nowMs);
  if (!before?.ok || before.total === null) return null;
  const line = roundLine("inflow_usd", before.total * (1 + offsetPercent / 100));
  return line > 0 ? line : null;
}

/**
 * The line of a one-day market on one app (about `day`, opening the day before): its average daily money in over the
 * latest 7 published days, moved by `offsetPercent`, then rounded. Same single read (one credit) as a week line.
 */
export async function afrifluxDayLine(venue: string, day: string, offsetPercent = 0, env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): Promise<number | null> {
  // The market opens the day before `day`: the 7 days used are the latest AfriFlux has finished by now.
  void day;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const before = await weekBefore(venue, today, env, nowMs);
  if (!before?.ok || before.total === null) return null;
  const line = roundLine("inflow_usd", (before.total / LINE_DAYS) * (1 + offsetPercent / 100));
  return line > 0 ? line : null;
}

/** Whether both apps of a head-to-head market are big enough for it (one credit each). */
export async function afrifluxPairBigEnough(venue: string, versusVenue: string, startDate: string, env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): Promise<boolean> {
  const first = await weekBefore(venue, startDate, env, nowMs);
  if (!first?.ok) return false;
  const second = await weekBefore(versusVenue, startDate, env, nowMs);
  return second?.ok === true;
}

/** Test hook: forget size checks that failed. */
export function clearAfrifluxSizeChecks(): void {
  failedSizeChecks.clear();
}

/** Pure: the settled point for `day`; throws until AfriFlux marks the day complete. */
export function completeDay(points: readonly AfrifluxPoint[], day: string): AfrifluxPoint {
  const point = points.find((item) => item.period === day);
  if (!point) throw new Error(`AfriFlux has no figure for ${day} yet.`);
  if (!point.complete) throw new Error(`AfriFlux has not finished ${day} yet.`);
  return point;
}

/** Evidence: one product's figures for one complete UTC day. data.inflow_usd and data.wallets are the metrics. */
export async function afrifluxDayEvidence(venue: string, day: string): Promise<DataSourceResult<{
  venue: string; slug: string; day: string; inflow_usd: number | null; wallets: number | null; complete: true;
}>> {
  const slug = await afrifluxVenueSlug(venue);
  if (!slug) throw new Error(`AfriFlux does not track ${venue}.`);
  const { fetched, points } = await dailyFlows(slug, day, day);
  const point = completeDay(points, day);
  return {
    provider: "afriflux",
    sourceUrl: fetched.sourceUrl,
    retrievedAt: fetched.retrievedAt,
    contentHash: createHash("sha256").update(fetched.text).digest("hex"),
    data: { venue, slug, day, inflow_usd: point.inflow_usd, wallets: point.wallets, complete: true },
  };
}

/**
 * Evidence: one app's money in over a whole period (a weekly market), and for a head-to-head market the other app's too
 * and the first app's lead. Throws until AfriFlux marks every day of the period complete. data.inflow_usd and
 * data.inflow_lead are the metrics.
 */
export async function afrifluxPeriodEvidence(venue: string, startDate: string, endDate: string, versusVenue?: string): Promise<DataSourceResult<{
  venue: string; slug: string; startDate: string; endDate: string; inflow_usd: number; complete: true;
  versusVenue?: string; versus_inflow_usd?: number; inflow_lead?: number;
}>> {
  const read = async (name: string) => {
    const slug = await afrifluxVenueSlug(name);
    if (!slug) throw new Error(`AfriFlux does not track ${name}.`);
    const { fetched, points } = await dailyFlows(slug, startDate, endDate);
    const total = periodTotal(points, "inflow_usd", startDate, endDate);
    if (total === null) throw new Error(`AfriFlux has not finished every day from ${startDate} to ${endDate} for ${name} yet.`);
    return { slug, fetched, total };
  };
  const main = await read(venue);
  const versus = versusVenue ? await read(versusVenue) : null;
  const hash = createHash("sha256").update(main.fetched.text);
  if (versus) hash.update(versus.fetched.text);
  return {
    provider: "afriflux",
    sourceUrl: main.fetched.sourceUrl,
    retrievedAt: versus && versus.fetched.retrievedAt < main.fetched.retrievedAt ? versus.fetched.retrievedAt : main.fetched.retrievedAt,
    contentHash: hash.digest("hex"),
    data: {
      venue, slug: main.slug, startDate, endDate, inflow_usd: main.total, complete: true,
      ...(versus ? { versusVenue, versus_inflow_usd: versus.total, inflow_lead: main.total - versus.total } : {}),
    },
  };
}
