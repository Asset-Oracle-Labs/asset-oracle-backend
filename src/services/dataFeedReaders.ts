import type { DataFeed } from "./dataFeedCatalog.js";
import type { DataReading } from "./dataFeeds.js";
import { fredObservations } from "./dataProviders.js";
import { isSignedFredQuery } from "./fredSpot.js";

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
