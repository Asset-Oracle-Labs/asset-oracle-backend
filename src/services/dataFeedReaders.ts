import { createHash } from "node:crypto";
import type { DataFeed } from "./dataFeedCatalog.js";
import type { DataReading } from "./dataFeeds.js";
import { fredObservations } from "./dataProviders.js";
import { isSignedFredQuery } from "./fredSpot.js";
import { NGX_ALL_SHARE, fetchAsiCloses, fetchNgxIndices, parseIndexValue } from "./ngnMarketProvider.js";

/**
 * Asset Oracle Data readers for feeds that are read directly (not through the market evidence readers), so each value
 * is dated to the day, week or month it is about rather than to the time it was read.
 */

/** FRED transformations whose result is a percent change, published officially to one decimal place. */
const ONE_DECIMAL_UNITS = new Set(["pc1", "pch", "pca"]);
/**
 * How many of the newest FRED observations one read asks for and stores: enough to step over holiday blanks (".") and
 * to fill about two weeks of daily history (a month's worth of weeks, most of a year of months) in one request.
 */
const FRED_FEED_LIMIT = 10;

/**
 * Pure: every FRED observation in the answer that has a value, newest first, with the date it is for. FRED marks a
 * missing value (a holiday) with "."; those are skipped. A percent change (units pc1, pch, pca) is rounded to one
 * decimal, as the official releases publish it. A plain level must be above zero unless the series can be zero or
 * negative (a gap, a change).
 */
export function parseFredFeedObservations(data: unknown, query: { seriesId?: unknown; units?: unknown }): Array<{ value: number; date: string }> {
  const observations = (data as { observations?: unknown } | null)?.observations;
  if (!Array.isArray(observations)) return [];
  const signed = isSignedFredQuery(query);
  const units = typeof query.units === "string" ? query.units : "";
  const found: Array<{ value: number; date: string }> = [];
  for (const item of observations) {
    const record = item as { value?: unknown; date?: unknown } | null;
    const raw = record?.value;
    const date = record?.date;
    if (typeof raw !== "string" || raw.trim() === "." || raw.trim() === "") continue;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    let value = Number(raw);
    if (!Number.isFinite(value) || (!signed && value <= 0)) continue;
    if (ONE_DECIMAL_UNITS.has(units)) value = Number(value.toFixed(1));
    found.push({ value, date });
  }
  return found.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * A FRED feed: its newest observations (newest first), each dated to the day (or the week's or month's date) FRED
 * gives for it. Each is stored once; an observation already stored is left as first published.
 */
export async function readFredFeed(feed: DataFeed): Promise<DataReading[]> {
  const seriesId = String(feed.query.seriesId ?? "");
  const units = feed.query.units ? String(feed.query.units) : undefined;
  const reading = await fredObservations(seriesId, undefined, undefined, units, FRED_FEED_LIMIT);
  const observations = parseFredFeedObservations(reading.data, feed.query);
  if (observations.length === 0) throw new Error(`FRED answered but gave no usable recent value for ${seriesId}.`);
  return observations.map((observation) => ({
    feedId: feed.id, value: observation.value, unit: feed.unit, provider: reading.provider, sourceUrl: reading.sourceUrl,
    observedAt: `${observation.date}T00:00:00.000Z`, retrievedAt: reading.retrievedAt, contentHash: reading.contentHash,
  }));
}

// ---------- Nigerian stocks (NGX) ----------

const LAGOS_OFFSET_MS = 3_600_000;
/** NGX trades 10:00 to 14:30 Lagos time and a close is final by 15:00; nothing is read from 09:00 to 15:00 on weekdays. */
const NGX_QUIET_FROM_HOUR = 9;
const NGX_CLOSE_FINAL_HOUR = 15;

function lagos(ms: number): { date: string; hour: number; weekday: number } {
  const shifted = new Date(ms + LAGOS_OFFSET_MS);
  return { date: shifted.toISOString().slice(0, 10), hour: shifted.getUTCHours(), weekday: shifted.getUTCDay() };
}

/**
 * Pure: whether an NGX index feed may be read now. Not during a weekday's trading hours (from an hour before the open
 * until the close is final), when the latest index values are not a close.
 */
export function ngxReadWindowOpen(nowMs: number): boolean {
  const { hour, weekday } = lagos(nowMs);
  if (weekday === 0 || weekday === 6) return true;
  return hour < NGX_QUIET_FROM_HOUR || hour >= NGX_CLOSE_FINAL_HOUR;
}

/**
 * Pure: the trading day whose close the latest index values are, read outside trading hours: today from 15:00 Lagos
 * on a weekday, otherwise the weekday before. (A public holiday is not known here; see readNgxFeed.)
 */
export function ngxCurrentCloseDay(nowMs: number): string {
  const { date, hour, weekday } = lagos(nowMs);
  let cursor = Date.parse(`${date}T00:00:00Z`);
  if (!(weekday >= 1 && weekday <= 5 && hour >= NGX_CLOSE_FINAL_HOUR)) {
    do { cursor -= 86_400_000; } while ([0, 6].includes(new Date(cursor).getUTCDay()));
  }
  return new Date(cursor).toISOString().slice(0, 10);
}

/** One run reads each NGX endpoint at most once, whatever the number of index feeds (the free plan is 3,000 calls a month). */
let asiCloses: ReturnType<typeof fetchAsiCloses> | null = null;
let ngxIndices: ReturnType<typeof fetchNgxIndices> | null = null;
function cachedAsiCloses() {
  asiCloses ??= fetchAsiCloses(5);
  asiCloses.catch(() => { asiCloses = null; });
  return asiCloses;
}
function cachedNgxIndices() {
  ngxIndices ??= fetchNgxIndices();
  ngxIndices.catch(() => { ngxIndices = null; });
  return ngxIndices;
}

/**
 * An NGX index feed, dated to its trading day. The All-Share comes from the dated daily closes. The other indices have
 * no date on the free plan, so they are read only outside trading hours and dated to the newest All-Share close; if
 * that close is not the expected trading day yet (not filed, or a public holiday), nothing is stored and the feed is
 * tried again later.
 */
export async function readNgxFeed(feed: DataFeed, nowMs = Date.now()): Promise<DataReading> {
  const symbol = String(feed.query.stockIndex ?? "").trim().toUpperCase();
  if (!ngxReadWindowOpen(nowMs)) throw new Error("NGX is trading; its index values are read after the close.");
  const closes = await cachedAsiCloses();
  const newest = closes.closes.reduce((best, row) => (row.date > best.date ? row : best));
  if (symbol === NGX_ALL_SHARE) {
    return {
      feedId: feed.id, value: newest.asi, unit: feed.unit, provider: "ngnmarket", sourceUrl: closes.sourceUrl,
      observedAt: `${newest.date}T00:00:00.000Z`, retrievedAt: closes.retrievedAt,
      contentHash: createHash("sha256").update(closes.text).digest("hex"),
    };
  }
  const expected = ngxCurrentCloseDay(nowMs);
  if (newest.date !== expected) throw new Error(`The ${expected} NGX close is not filed yet (or the exchange was closed that day).`);
  const fetched = await cachedNgxIndices();
  const index = parseIndexValue(fetched.body, symbol);
  return {
    feedId: feed.id, value: index.value, unit: feed.unit, provider: "ngnmarket", sourceUrl: fetched.sourceUrl,
    observedAt: `${newest.date}T00:00:00.000Z`, retrievedAt: fetched.retrievedAt,
    contentHash: createHash("sha256").update(fetched.text).digest("hex"),
  };
}
