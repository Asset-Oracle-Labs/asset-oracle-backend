import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * Milestone 3 Regional sources. Every one has an API and history, so every market fetches its own evidence:
 *
 * - Open-Meteo (weather, air quality, marine, flood). Free for testing; before mainnet OPEN_METEO_API_KEY is set and the
 *   paid ("customer-") hosts are used.
 * - USGS earthquake catalogue (free, no key).
 * - NASA FIRMS satellite fire detections (free key: NASA_FIRMS_MAP_KEY; without it these markets are not made).
 * - Wikipedia page views (Wikimedia REST API, free, no key).
 *
 * The "line" of a market (the X in "above X") is never hard-coded: it comes from the recent values of the same place or
 * page (see the recent* functions), so each question stays close to 50/50.
 */

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 5_000_000;
const USER_AGENT = "AssetOracle/1.0 (https://assetoracleapp.xyz; markets data)";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const OPEN_METEO_KINDS = ["temperature_max", "precipitation", "pm2_5", "wave_height", "river_discharge"] as const;
export type OpenMeteoKind = typeof OPEN_METEO_KINDS[number];

/** The evidence metric each kind settles on (the value for the market's single day). */
export const OPEN_METEO_KIND_METRIC: Record<OpenMeteoKind, string> = {
  temperature_max: "daily.temperature_2m_max.0",
  precipitation: "daily.precipitation_sum.0",
  pm2_5: "daily.pm2_5_mean.0",
  wave_height: "daily.wave_height_max.0",
  river_discharge: "daily.river_discharge.0",
};

/** Days of history behind each kind's line: rain swings more, so it looks back further. */
const LINE_DAYS: Record<OpenMeteoKind, number> = {
  temperature_max: 7, precipitation: 14, pm2_5: 7, wave_height: 7, river_discharge: 7,
};

function checkCoordinates(latitude: number, longitude: number): void {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("Invalid coordinates.");
  }
}

/**
 * Open-Meteo use (owner, 24 Dec 2026): the free daily allowance ran out before the 07:30 run, so the air-quality and
 * river markets could not be made. Each answer is now reused for an hour (the data changes hourly at most), and once
 * a host says its daily limit is reached it is not asked again until the limit resets at 00:00 UTC, so failed requests
 * stop using the allowance up too.
 */
const OPEN_METEO_CACHE_MS = 60 * 60_000;
const openMeteoCache = new Map<string, { expires: number; value: Promise<{ text: string; sourceUrl: string; retrievedAt: string }> }>();
const openMeteoDailyLimitUntil = new Map<string, number>();
let openMeteoRequests = 0;

/** How many requests this process has sent to Open-Meteo (cached answers not counted), for the run log. */
export function openMeteoRequestCount(): number { return openMeteoRequests; }

/** Pure: the next 00:00 UTC after a time, when Open-Meteo's daily allowance resets. */
export function nextUtcMidnight(nowMs: number): number {
  const day = new Date(nowMs);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

async function getText(provider: string, url: URL, redact: string[] = []): Promise<{ text: string; sourceUrl: string; retrievedAt: string }> {
  if (provider !== "open-meteo") return fetchText(provider, url, redact);
  const now = Date.now();
  const blockedUntil = openMeteoDailyLimitUntil.get(url.host) ?? 0;
  if (now < blockedUntil) {
    throw new Error(`open-meteo returned HTTP 429 (daily limit reached earlier; not asked again until ${new Date(blockedUntil).toISOString().slice(11, 16)} UTC).`);
  }
  const key = url.toString();
  for (const [cachedKey, entry] of openMeteoCache) if (entry.expires <= now) openMeteoCache.delete(cachedKey);
  const hit = openMeteoCache.get(key);
  if (hit) return hit.value;
  openMeteoRequests++;
  const value = fetchText(provider, url, redact);
  openMeteoCache.set(key, { expires: now + OPEN_METEO_CACHE_MS, value });
  value.catch((error) => {
    if (openMeteoCache.get(key)?.value === value) openMeteoCache.delete(key);
    if (error instanceof Error && /HTTP 429\b/.test(error.message) && /daily/i.test(error.message)) {
      openMeteoDailyLimitUntil.set(url.host, nextUtcMidnight(Date.now()));
    }
  });
  return value;
}

async function fetchText(provider: string, url: URL, redact: string[] = []): Promise<{ text: string; sourceUrl: string; retrievedAt: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept: "application/json, text/csv", "user-agent": USER_AGENT }, signal: controller.signal });
    if (!response.ok) {
      // A rate limit says which limit it hit (minute, hour or day), so the log shows whether waiting helps.
      // Any other refusal keeps the start of the provider's own answer, so the run log shows why (owner, 24 Dec 2026:
      // NASA FIRMS answered HTTP 400 with no reason shown). The answer passes through the same redaction as the URL.
      const body = await response.text().catch(() => "");
      let reason = response.status === 429 ? limitReason(body) : body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
      for (const secret of redact) if (secret) reason = reason.split(secret).join("[REDACTED]");
      throw new Error(`${provider} returned HTTP ${response.status}${reason ? ` (${reason})` : ""}.`);
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error(`${provider} response exceeded the size limit.`);
    let sourceUrl = url.toString();
    for (const secret of redact) if (secret) sourceUrl = sourceUrl.split(secret).join("[REDACTED]");
    const safe = new URL(sourceUrl);
    if (safe.searchParams.has("apikey")) safe.searchParams.set("apikey", "[REDACTED]");
    return { text, sourceUrl: safe.toString(), retrievedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error(`${provider} request timed out.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Pure: the short reason a provider gives for a rate limit (Open-Meteo answers {"error":true,"reason":"..."}). */
export function limitReason(body: string): string {
  let reason = "";
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    if (typeof parsed?.reason === "string") reason = parsed.reason;
  } catch {
    reason = "";
  }
  return reason.replace(/[^\x20-\x7E]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function asResult<T>(provider: string, fetched: { text: string; sourceUrl: string; retrievedAt: string }, data: T): DataSourceResult<T> {
  return {
    provider,
    sourceUrl: fetched.sourceUrl,
    retrievedAt: fetched.retrievedAt,
    contentHash: createHash("sha256").update(fetched.text).digest("hex"),
    data,
  };
}

// ---------------------------------------------------------------- Open-Meteo

/** The API host for a kind; with OPEN_METEO_API_KEY set, the paid ("customer-") host and the key. */
export function openMeteoUrl(kind: OpenMeteoKind, env: NodeJS.ProcessEnv = process.env): URL {
  const key = env.OPEN_METEO_API_KEY?.trim();
  const base = kind === "pm2_5" ? "air-quality-api.open-meteo.com/v1/air-quality"
    : kind === "wave_height" ? "marine-api.open-meteo.com/v1/marine"
    : kind === "river_discharge" ? "flood-api.open-meteo.com/v1/flood"
    : "api.open-meteo.com/v1/forecast";
  const url = new URL(`https://${key ? "customer-" : ""}${base}`);
  if (key) url.searchParams.set("apikey", key);
  return url;
}

/**
 * The fallback host for city heat and rain: Open-Meteo's historical-forecast API serves the same forecast models' past
 * days from its own host, so when the forecast host turns a call away with HTTP 429 (shared free limit) the line and
 * the evidence still come from Open-Meteo. Other kinds already have their own hosts and no fallback.
 */
export function openMeteoFallbackUrl(kind: OpenMeteoKind, env: NodeJS.ProcessEnv = process.env): URL | null {
  if (kind !== "temperature_max" && kind !== "precipitation") return null;
  const key = env.OPEN_METEO_API_KEY?.trim();
  const url = new URL(`https://${key ? "customer-" : ""}historical-forecast-api.open-meteo.com/v1/forecast`);
  if (key) url.searchParams.set("apikey", key);
  return url;
}

/** After a 429 from the forecast host, go straight to the fallback for a while instead of asking again for each city. */
const FORECAST_COOLDOWN_MS = 10 * 60_000;
let forecastLimitedUntil = 0;

function isRateLimited(error: unknown): boolean {
  return error instanceof Error && /HTTP 429\b/.test(error.message);
}

/**
 * One Open-Meteo request for a kind over [start, end] (UTC days). City heat and rain fall back to the
 * historical-forecast host when the forecast host is rate limited.
 */
async function fetchOpenMeteoDays(kind: OpenMeteoKind, latitude: number, longitude: number, start: string, end: string, nowMs = Date.now()) {
  const build = (base: URL) => {
    base.searchParams.set("latitude", String(latitude));
    base.searchParams.set("longitude", String(longitude));
    base.searchParams.set("start_date", start);
    base.searchParams.set("end_date", end);
    setKindParams(base, kind);
    return base;
  };
  const redact = [process.env.OPEN_METEO_API_KEY?.trim() ?? ""];
  const fallback = openMeteoFallbackUrl(kind);
  if (fallback && nowMs < forecastLimitedUntil) return getText("open-meteo", build(fallback), redact);
  try {
    return await getText("open-meteo", build(openMeteoUrl(kind)), redact);
  } catch (error) {
    if (!fallback || !isRateLimited(error)) throw error;
    forecastLimitedUntil = nowMs + FORECAST_COOLDOWN_MS;
    console.warn(`Open-Meteo forecast host is rate limited (${error instanceof Error ? error.message : "HTTP 429"}); using the historical-forecast host.`);
    return getText("open-meteo", build(fallback), redact);
  }
}

function setKindParams(url: URL, kind: OpenMeteoKind): void {
  if (kind === "pm2_5") url.searchParams.set("hourly", "pm2_5");
  else if (kind === "wave_height") url.searchParams.set("daily", "wave_height_max");
  else if (kind === "river_discharge") url.searchParams.set("daily", "river_discharge");
  else url.searchParams.set("daily", kind === "temperature_max" ? "temperature_2m_max" : "precipitation_sum");
  url.searchParams.set("timezone", "UTC");
}

/** Pure: one value per UTC day, from a daily or (air quality) hourly Open-Meteo response. Missing values are left out. */
export function openMeteoDailyValues(body: unknown, kind: OpenMeteoKind): Array<{ day: string; value: number }> {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  if (kind === "pm2_5") {
    const hourly = record.hourly as { time?: unknown; pm2_5?: unknown } | undefined;
    const times = Array.isArray(hourly?.time) ? hourly!.time as unknown[] : [];
    const values = Array.isArray(hourly?.pm2_5) ? hourly!.pm2_5 as unknown[] : [];
    const byDay = new Map<string, number[]>();
    times.forEach((time, index) => {
      const value = Number(values[index]);
      if (typeof time !== "string" || values[index] === null || !Number.isFinite(value)) return;
      const day = time.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day)!.push(value);
    });
    // A day counts only with at least 20 of its 24 hours, so a half-reported day never settles a market.
    return [...byDay].filter(([, list]) => list.length >= 20)
      .map(([day, list]) => ({ day, value: Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10 }));
  }
  const daily = record.daily as Record<string, unknown> | undefined;
  const field = kind === "temperature_max" ? "temperature_2m_max" : kind === "precipitation" ? "precipitation_sum"
    : kind === "wave_height" ? "wave_height_max" : "river_discharge";
  const times = Array.isArray(daily?.time) ? daily!.time as unknown[] : [];
  const values = Array.isArray(daily?.[field]) ? daily![field] as unknown[] : [];
  return times.flatMap((time, index) => {
    const value = Number(values[index]);
    return typeof time === "string" && values[index] !== null && Number.isFinite(value) ? [{ day: time.slice(0, 10), value }] : [];
  });
}

/** Pure: the line for a kind from its recent daily values, rounded to the nearest half (rain: at least 1 mm). */
export function lineFromRecent(values: number[], kind: OpenMeteoKind): number | null {
  if (values.length < 3) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const step = kind === "river_discharge" ? 10 : kind === "wave_height" ? 0.1 : 0.5;
  let line = Math.round(mean / step) * step;
  if (kind === "precipitation") line = Math.max(1, line);
  if (kind === "pm2_5") line = Math.max(5, line);
  return Math.round(line * 100) / 100;
}

/** The current line for one place: the average of the last days before today, rounded. Null when unreadable. */
export async function openMeteoRecentLine(kind: OpenMeteoKind, latitude: number, longitude: number, nowMs = Date.now()): Promise<number | null> {
  checkCoordinates(latitude, longitude);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  try {
    let fetched: { text: string };
    if (openMeteoFallbackUrl(kind)) {
      // City heat and rain: the last LINE_DAYS complete days by date, so the fallback host can serve them too.
      fetched = await fetchOpenMeteoDays(kind, latitude, longitude, addDays(today, -LINE_DAYS[kind]), addDays(today, -1), nowMs);
    } else {
      const url = openMeteoUrl(kind);
      url.searchParams.set("latitude", String(latitude));
      url.searchParams.set("longitude", String(longitude));
      url.searchParams.set("past_days", String(LINE_DAYS[kind]));
      url.searchParams.set("forecast_days", "1");
      setKindParams(url, kind);
      fetched = await getText("open-meteo", url);
    }
    const values = openMeteoDailyValues(JSON.parse(fetched.text), kind).filter((item) => item.day < today).map((item) => item.value);
    return lineFromRecent(values, kind);
  } catch (error) {
    console.error(`Open-Meteo ${kind} line unavailable:`, error instanceof Error ? error.message : "Unknown error");
    return null;
  }
}

/**
 * Evidence: the value for one UTC day, as { daily: { <field>: [value] } } so the metric path ends in ".0".
 * Throws (no evidence; the market waits) when the day has no complete value yet.
 */
export async function openMeteoDayEvidence(kind: OpenMeteoKind, latitude: number, longitude: number, day: string): Promise<DataSourceResult<Record<string, unknown>>> {
  checkCoordinates(latitude, longitude);
  if (!DAY.test(day)) throw new Error("Invalid Open-Meteo day.");
  const fetched = await fetchOpenMeteoDays(kind, latitude, longitude, day, day);
  const value = openMeteoDailyValues(JSON.parse(fetched.text), kind).find((item) => item.day === day)?.value;
  if (value === undefined) throw new Error(`Open-Meteo has no complete ${kind} value for ${day} yet.`);
  const field = OPEN_METEO_KIND_METRIC[kind].split(".")[1];
  return asResult("open-meteo", fetched, { daily: { time: [day], [field]: [value] }, kind, latitude, longitude, day });
}

// ---------------------------------------------------------------- USGS earthquakes

export type Bbox = { minLatitude: number; maxLatitude: number; minLongitude: number; maxLongitude: number };

export function usgsCountUrl(start: string, end: string, minMagnitude: number, bbox?: Bbox): URL {
  if (!DAY.test(start) || !DAY.test(end) || start > end) throw new Error("Invalid USGS date range.");
  if (!Number.isFinite(minMagnitude) || minMagnitude < 2 || minMagnitude > 9.5) throw new Error("Invalid USGS magnitude.");
  const url = new URL("https://earthquake.usgs.gov/fdsnws/event/1/count");
  url.searchParams.set("format", "geojson");
  url.searchParams.set("starttime", `${start}T00:00:00`);
  // endtime is exclusive at the second given, so the last day is counted to its end.
  url.searchParams.set("endtime", `${end}T23:59:59`);
  url.searchParams.set("minmagnitude", String(minMagnitude));
  url.searchParams.set("eventtype", "earthquake");
  if (bbox) {
    url.searchParams.set("minlatitude", String(bbox.minLatitude));
    url.searchParams.set("maxlatitude", String(bbox.maxLatitude));
    url.searchParams.set("minlongitude", String(bbox.minLongitude));
    url.searchParams.set("maxlongitude", String(bbox.maxLongitude));
  }
  return url;
}

/** Pure: the count in a USGS count response. */
export function parseUsgsCount(body: unknown): number | null {
  const count = Number((body as { count?: unknown } | null)?.count);
  return Number.isInteger(count) && count >= 0 ? count : null;
}

export async function usgsCount(start: string, end: string, minMagnitude: number, bbox?: Bbox): Promise<DataSourceResult<{ count: number; start: string; end: string; minMagnitude: number }>> {
  const fetched = await getText("usgs", usgsCountUrl(start, end, minMagnitude, bbox));
  const count = parseUsgsCount(JSON.parse(fetched.text));
  if (count === null) throw new Error("USGS did not return a count.");
  return asResult("usgs", fetched, { count, start, end, minMagnitude });
}

// ---------------------------------------------------------------- NASA FIRMS fires

export function firmsMapKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.NASA_FIRMS_MAP_KEY?.trim();
  return key && /^[A-Za-z0-9]{16,64}$/.test(key) ? key : null;
}

/** Pure: rows in a FIRMS CSV (header excluded). */
export function countFirmsRows(csv: string): number {
  const lines = csv.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0 || !/latitude/i.test(lines[0])) throw new Error("NASA FIRMS returned an unexpected response.");
  return lines.length - 1;
}

export const FIRMS_MAX_DAYS_PER_REQUEST = 5;

/** Pure: consecutive requests of at most 5 days that cover `days` days from `start`. */
export function firmsChunks(start: string, days: number): Array<{ start: string; days: number }> {
  const chunks: Array<{ start: string; days: number }> = [];
  for (let offset = 0; offset < days; offset += FIRMS_MAX_DAYS_PER_REQUEST) {
    chunks.push({ start: addDays(start, offset), days: Math.min(FIRMS_MAX_DAYS_PER_REQUEST, days - offset) });
  }
  return chunks;
}

/** Fire detections (VIIRS, near real time) in a country over `days` days starting on `start` (at most 10). */
export async function firmsCount(countryIso3: string, start: string, days: number): Promise<DataSourceResult<{ count: number; country: string; start: string; days: number }>> {
  const key = firmsMapKey();
  if (!key) throw new Error("NASA_FIRMS_MAP_KEY is not set; wildfire markets are switched off.");
  if (!/^[A-Z]{3}$/.test(countryIso3) || !DAY.test(start) || !Number.isInteger(days) || days < 1 || days > 10) {
    throw new Error("Invalid NASA FIRMS query.");
  }
  // FIRMS answers at most 5 days per request (HTTP 400 for more), so a week is read as 5 days and then 2.
  let count = 0;
  const texts: string[] = [];
  let first: { text: string; sourceUrl: string; retrievedAt: string } | null = null;
  for (const chunk of firmsChunks(start, days)) {
    const url = new URL(`https://firms.modaps.eosdis.nasa.gov/api/country/csv/${key}/VIIRS_SNPP_NRT/${countryIso3}/${chunk.days}/${chunk.start}`);
    const fetched = await getText("nasa-firms", url, [key]);
    count += countFirmsRows(fetched.text);
    texts.push(fetched.text);
    first ??= fetched;
  }
  return asResult("nasa-firms", { ...first!, text: texts.join("\n") }, { count, country: countryIso3, start, days });
}

// ---------------------------------------------------------------- Wikipedia page views

const ARTICLE = /^[\p{L}\p{N}_().,'’&:-]{1,120}$/u;

export function wikipediaUrl(article: string, start: string, end: string, project = "en.wikipedia.org"): URL {
  if (!ARTICLE.test(article) || !DAY.test(start) || !DAY.test(end) || start > end || !/^[a-z]{2,3}\.wikipedia\.org$/.test(project)) {
    throw new Error("Invalid Wikipedia page-views query.");
  }
  const compact = (day: string) => `${day.replaceAll("-", "")}00`;
  return new URL(`https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/${project}/all-access/user/${encodeURIComponent(article)}/daily/${compact(start)}/${compact(end)}`);
}

/** Pure: total views and the number of days reported. */
export function sumPageViews(body: unknown): { views: number; days: number } {
  const items = Array.isArray((body as { items?: unknown } | null)?.items) ? (body as { items: unknown[] }).items : [];
  let views = 0, days = 0;
  for (const item of items) {
    const value = Number((item as { views?: unknown }).views);
    if (Number.isFinite(value) && value >= 0) { views += value; days++; }
  }
  return { views, days };
}

/** Views of one article from `start` to `end` (UTC days). Throws until every day of the window is published. */
export async function wikipediaViews(article: string, start: string, end: string): Promise<DataSourceResult<{ views: number; article: string; start: string; end: string }>> {
  const fetched = await getText("wikipedia", wikipediaUrl(article, start, end));
  const { views, days } = sumPageViews(JSON.parse(fetched.text));
  const expected = Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;
  if (days < expected) throw new Error(`Wikipedia has published ${days} of ${expected} days for ${article} so far.`);
  return asResult("wikipedia", fetched, { views, article, start, end });
}

/** Pure: the UTC day `offset` days from `day`. */
export function addDays(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
}

/** Display only (Regional cards): the forecast chance of rain on one UTC day, in percent. Never used to resolve. */
export async function openMeteoRainChance(latitude: number, longitude: number, day: string): Promise<number | null> {
  checkCoordinates(latitude, longitude);
  if (!DAY.test(day)) return null;
  const url = openMeteoUrl("precipitation");
  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  url.searchParams.set("start_date", day);
  url.searchParams.set("end_date", day);
  url.searchParams.set("daily", "precipitation_probability_max");
  url.searchParams.set("timezone", "UTC");
  const fetched = await getText("open-meteo", url, [process.env.OPEN_METEO_API_KEY?.trim() ?? ""]);
  const value = Number((JSON.parse(fetched.text) as { daily?: { precipitation_probability_max?: unknown[] } }).daily?.precipitation_probability_max?.[0]);
  return Number.isFinite(value) ? Math.round(value) : null;
}
