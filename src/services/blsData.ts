import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * US Bureau of Labor Statistics (BLS) public API. Without a key it uses version 1 (about 25 requests a day per address,
 * and on a shared host the address is shared with other apps, so the allowance can be used up before Asset Oracle reads
 * anything). With BLS_API_KEY set (a free BLS registration key) it uses version 2, which allows 500 requests a day per key.
 *
 * BLS publishes each report at 8:30am Eastern on a date fixed in advance. Its release schedule is read from the official
 * calendar file (bls.ics), so every market closes just before a real release and settles just after it, on the figure
 * for the month that release covers. The figure is the first published value (the initial release, not later revisions).
 * If the month is not in the data yet (a delayed release), no evidence is recorded and the market waits.
 */
const API_BASE_V1 = "https://api.bls.gov/publicAPI/v1/timeseries/data/";
const API_BASE_V2 = "https://api.bls.gov/publicAPI/v2/timeseries/data/";

/** The free BLS registration key, when the owner has added one. */
export function blsApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.BLS_API_KEY?.trim();
  return key ? key : null;
}

/** Pure: the request URL for one series, and the same URL with the key hidden (the one that is stored and shown). */
export function blsSeriesUrls(seriesId: string, key: string | null): { request: URL; shown: string } {
  if (!SERIES.test(seriesId)) throw new Error("Invalid BLS series ID.");
  const request = new URL(encodeURIComponent(seriesId), key ? API_BASE_V2 : API_BASE_V1);
  if (!key) return { request, shown: request.toString() };
  request.searchParams.set("registrationkey", key);
  const shown = new URL(request);
  shown.searchParams.set("registrationkey", "[REDACTED]");
  return { request, shown: shown.toString() };
}
const SCHEDULE_URL = "https://www.bls.gov/schedule/news_release/bls.ics";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 5_000_000;
/** BLS refuses requests without a descriptive User-Agent. */
const USER_AGENT = "AssetOracle/1.0 (market resolution; contact via assetoracle GitHub)";
const SERIES = /^[A-Z0-9]{6,30}$/;

export const BLS_MEASURES = ["yoy_percent", "level", "monthly_change", "mom_percent"] as const;
export type BlsMeasure = typeof BLS_MEASURES[number];
export const BLS_RELEASES = ["Consumer Price Index", "Employment Situation", "Producer Price Index"] as const;

export type BlsPoint = { year: number; month: number; value: number };
export type BlsReading = {
  series_id: string;
  measure: BlsMeasure;
  period: string;
  value: number;
  inputs: BlsPoint[];
};

// ---------- Release calendar ----------

/** The UTC time of a wall-clock time in New York (handles daylight saving). */
export function easternToUtcMs(year: number, month: number, day: number, hour: number, minute: number): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall + 5 * 3_600_000;
  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(new Date(guess));
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const shown = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
    guess += wall - shown;
  }
  return guess;
}

export type BlsRelease = { name: string; at: number };

/** Pure: the releases in the BLS calendar file. Lines may be folded; only SUMMARY and DTSTART are used. */
export function parseBlsSchedule(ics: string): BlsRelease[] {
  const unfolded = ics.replace(/\r?\n[ \t]/g, "");
  const releases: BlsRelease[] = [];
  for (const block of unfolded.split("BEGIN:VEVENT").slice(1)) {
    const summary = /\nSUMMARY[^:\n]*:([^\r\n]+)/.exec(`\n${block}`)?.[1]?.trim();
    const start = /\nDTSTART[^:\n]*:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/.exec(`\n${block}`);
    if (!summary || !start) continue;
    const [, y, mo, d, h, mi] = start.map(Number) as unknown as number[];
    const at = /\nDTSTART[^:\n]*:\d{8}T\d{6}Z/.test(`\n${block}`)
      ? Date.UTC(y, mo - 1, d, h, mi)
      : easternToUtcMs(y, mo, d, h, mi);
    if (Number.isFinite(at)) releases.push({ name: summary, at });
  }
  return releases.sort((a, b) => a.at - b.at);
}

/** The month a release reports on: the month before the release month (true for CPI, PPI and the jobs report). */
export function referenceMonthFor(releaseAt: number): { year: number; month: number } {
  const date = new Date(releaseAt);
  const month = date.getUTCMonth(); // 0-based release month = 1-based previous month
  return month === 0 ? { year: date.getUTCFullYear() - 1, month: 12 } : { year: date.getUTCFullYear(), month };
}

export function monthName(year: number, month: number): string {
  return `${new Date(Date.UTC(year, month - 1, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" })} ${year}`;
}

// ---------- Series data ----------

/** Pure: monthly points from a v1 timeseries reply (M01..M12 only; annual averages M13 are skipped). */
export function parseBlsSeries(body: unknown, seriesId: string): BlsPoint[] {
  const results = body && typeof body === "object" ? (body as { status?: unknown; Results?: { series?: unknown } }) : null;
  if (!results || results.status !== "REQUEST_SUCCEEDED") {
    // BLS says why in "message" (for example that the daily limit for this address was reached).
    const said = Array.isArray((results as { message?: unknown } | null)?.message)
      ? ((results as { message: unknown[] }).message.filter((line) => typeof line === "string") as string[]).join(" ").replace(/\s+/g, " ").trim().slice(0, 200)
      : "";
    throw new Error(said ? `BLS did not return a successful result: ${said}` : "BLS did not return a successful result.");
  }
  const series = Array.isArray(results.Results?.series) ? results.Results!.series as Array<Record<string, unknown>> : [];
  const match = series.find((entry) => entry.seriesID === seriesId);
  const points: BlsPoint[] = [];
  for (const row of Array.isArray(match?.data) ? match!.data as Array<Record<string, unknown>> : []) {
    const period = typeof row.period === "string" ? /^M(0[1-9]|1[0-2])$/.exec(row.period) : null;
    const value = Number(row.value);
    const year = Number(row.year);
    if (period && Number.isInteger(year) && Number.isFinite(value)) points.push({ year, month: Number(period[1]), value });
  }
  return points;
}

/** Pure: the market figure for one month, or null when that month (or a month it needs) is not published yet. */
export function blsMeasureFor(points: readonly BlsPoint[], measure: BlsMeasure, year: number, month: number): { value: number; inputs: BlsPoint[] } | null {
  const at = (y: number, m: number) => points.find((point) => point.year === y && point.month === m);
  const current = at(year, month);
  if (!current) return null;
  const previous = month === 1 ? at(year - 1, 12) : at(year, month - 1);
  const yearAgo = at(year - 1, month);
  switch (measure) {
    case "level": return { value: current.value, inputs: [current] };
    // Rounded to one decimal place, as BLS publishes these rates.
    case "yoy_percent": return yearAgo ? { value: Number((((current.value / yearAgo.value) - 1) * 100).toFixed(1)), inputs: [current, yearAgo] } : null;
    case "mom_percent": return previous ? { value: Number((((current.value / previous.value) - 1) * 100).toFixed(1)), inputs: [current, previous] } : null;
    case "monthly_change": return previous ? { value: Number((current.value - previous.value).toFixed(1)), inputs: [current, previous] } : null;
    default: return null;
  }
}

/** The newest month with a figure: the value a new market is compared against. */
export function latestBlsMeasure(points: readonly BlsPoint[], measure: BlsMeasure): { year: number; month: number; value: number } | null {
  const sorted = [...points].sort((a, b) => b.year - a.year || b.month - a.month);
  for (const point of sorted) {
    const reading = blsMeasureFor(points, measure, point.year, point.month);
    if (reading) return { year: point.year, month: point.month, value: reading.value };
  }
  return null;
}

async function getText(url: URL, accept: string): Promise<{ text: string; retrievedAt: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept, "user-agent": USER_AGENT }, signal: controller.signal });
    if (response.status === 429) throw new Error("BLS rate limit reached (HTTP 429).");
    if (!response.ok) throw new Error(`BLS returned HTTP ${response.status}.`);
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("BLS response exceeded the size limit.");
    return { text, retrievedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error(`BLS request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBlsSchedule(): Promise<BlsRelease[]> {
  return parseBlsSchedule((await getText(new URL(SCHEDULE_URL), "text/calendar")).text);
}

async function fetchSeries(seriesId: string): Promise<{ points: BlsPoint[]; text: string; sourceUrl: string; retrievedAt: string }> {
  const { request, shown } = blsSeriesUrls(seriesId, blsApiKey());
  const { text, retrievedAt } = await getText(request, "application/json");
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new Error("BLS returned an invalid JSON response."); }
  return { points: parseBlsSeries(body, seriesId), text, sourceUrl: shown, retrievedAt };
}

/** The newest published figure for each series and measure, used to set a new market's target. */
export async function fetchBlsLatest(series: ReadonlyArray<{ seriesId: string; measure: BlsMeasure }>): Promise<Map<string, { year: number; month: number; value: number }>> {
  const latest = new Map<string, { year: number; month: number; value: number }>();
  const cache = new Map<string, BlsPoint[] | null>();
  for (const { seriesId, measure } of series) {
    if (!cache.has(seriesId)) {
      try { cache.set(seriesId, (await fetchSeries(seriesId)).points); } catch (error) {
        console.error(`Could not read BLS series ${seriesId}:`, error instanceof Error ? error.message : "Unknown error");
        cache.set(seriesId, null);
      }
    }
    const points = cache.get(seriesId);
    const reading = points ? latestBlsMeasure(points, measure) : null;
    if (reading) latest.set(`${seriesId}|${measure}`, reading);
  }
  return latest;
}

/** Evidence for one market: the figure for its month, only once BLS has published it. */
export async function blsEvidence(seriesId: string, measure: BlsMeasure, year: number, month: number): Promise<DataSourceResult<BlsReading>> {
  if (!(BLS_MEASURES as readonly string[]).includes(measure)) throw new Error("Invalid BLS measure.");
  const { points, text, sourceUrl, retrievedAt } = await fetchSeries(seriesId);
  const reading = blsMeasureFor(points, measure, year, month);
  if (!reading) throw new Error(`BLS has not published ${seriesId} for ${monthName(year, month)} yet; waiting for the release.`);
  return {
    provider: "bls",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: { series_id: seriesId, measure, period: monthName(year, month), value: reading.value, inputs: reading.inputs },
  };
}

/** The newest published figure of one series and measure, with its source, in one request (Asset Oracle Data). */
export async function blsLatestEvidence(seriesId: string, measure: BlsMeasure): Promise<DataSourceResult<BlsReading & { year: number; month: number }>> {
  if (!(BLS_MEASURES as readonly string[]).includes(measure)) throw new Error("Invalid BLS measure.");
  const { points, text, sourceUrl, retrievedAt } = await fetchSeries(seriesId);
  const latest = latestBlsMeasure(points, measure);
  if (!latest) throw new Error(`BLS returned no usable figure for ${seriesId}.`);
  const reading = blsMeasureFor(points, measure, latest.year, latest.month);
  return {
    provider: "bls",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: {
      series_id: seriesId, measure, period: monthName(latest.year, latest.month), value: latest.value,
      inputs: reading?.inputs ?? [], year: latest.year, month: latest.month,
    },
  };
}
