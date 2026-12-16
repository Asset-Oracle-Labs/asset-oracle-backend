import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";
import { asRecord, numericIdFrom, plainTeam, type ExtraFixture } from "./extraSports.js";

/**
 * T20 cricket from CricketData.org (CricAPI v1), free plan: 100 hits a day. The key is read from
 * CRICKETDATA_API_KEY and sent as the apikey parameter; it is removed from every stored URL.
 *
 * Per generator run: the current series list (one hit), then the schedule of each featured series (one hit each,
 * normally two or three). Each market then reads its match once it is over (one hit, shared by the match's markets).
 * Only T20 matches are used: a T20 lasts about three and a half hours, inside the validators' window.
 */
export const CRICKET_SOURCE = "cricketdata";
export const CRICKET_MATCH_METRICS = ["winner_side", "home_runs", "total_wickets"] as const;
const BASE_URL = "https://api.cricapi.com/v1";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5_000_000;
const CACHE_TTL_MS = 120_000;

/** Series with a large audience (owner, 16 Dec 2026), with their typical first-innings T20 score. */
const FEATURED_SERIES: Array<{ pattern: RegExp; priority: number; runsLine: number }> = [
  { pattern: /t20 world cup/i, priority: 10, runsLine: 160.5 },
  { pattern: /indian premier league|\bipl\b/i, priority: 9, runsLine: 180.5 },
  { pattern: /big bash|\bbbl\b/i, priority: 8, runsLine: 165.5 },
  { pattern: /\bsa20\b/i, priority: 8, runsLine: 170.5 },
  { pattern: /pakistan super league|\bpsl\b/i, priority: 7, runsLine: 170.5 },
  { pattern: /international league t20|\bilt20\b/i, priority: 6, runsLine: 165.5 },
  { pattern: /the hundred/i, priority: -1, runsLine: 0 },
  { pattern: /caribbean premier league|\bcpl\b/i, priority: 6, runsLine: 160.5 },
  // International T20 series between the big nations.
  { pattern: /\b(india|australia|england|south africa|pakistan|new zealand|west indies|sri lanka)\b.*\b(india|australia|england|south africa|pakistan|new zealand|west indies|sri lanka)\b/i, priority: 9, runsLine: 165.5 },
];
const TOTAL_WICKETS_LINE = 12.5;

const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

async function fetchCricket<T>(path: string, params: Record<string, string>): Promise<DataSourceResult<T>> {
  const key = process.env.CRICKETDATA_API_KEY?.trim();
  if (!key) throw new Error("CRICKETDATA_API_KEY is required for cricket markets (CricketData.org, free key).");
  const url = new URL(`${BASE_URL}${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const storedUrl = url.toString();
  url.searchParams.set("apikey", key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: controller.signal });
    if (response.status === 429) throw new ProviderRateLimitError(CRICKET_SOURCE);
    if (!response.ok) throw new Error(`${CRICKET_SOURCE} returned HTTP ${response.status}.`);
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error(`${CRICKET_SOURCE} response exceeded the 5 MB limit.`);
    let data: T;
    try { data = JSON.parse(body) as T; } catch { throw new Error(`${CRICKET_SOURCE} returned an invalid JSON response.`); }
    const root = asRecord(data);
    if (root?.status === "failure") {
      const reason = String(root.reason ?? "unknown reason").slice(0, 200);
      if (/limit|hits|quota/i.test(reason)) throw new ProviderRateLimitError(CRICKET_SOURCE);
      throw new Error(`${CRICKET_SOURCE} refused the request: ${reason}`);
    }
    return {
      provider: CRICKET_SOURCE,
      sourceUrl: storedUrl,
      retrievedAt: new Date().toISOString(),
      contentHash: createHash("sha256").update(body).digest("hex"),
      data,
    };
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error(`${CRICKET_SOURCE} request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function cricketGet<T>(path: string, params: Record<string, string>): Promise<DataSourceResult<T>> {
  const now = Date.now();
  for (const [cachedKey, entry] of responseCache) if (entry.expires <= now) responseCache.delete(cachedKey);
  const cacheKey = `${path}?${new URLSearchParams(params)}`;
  const hit = responseCache.get(cacheKey);
  if (hit) return hit.promise as Promise<DataSourceResult<T>>;
  const promise = fetchCricket<T>(path, params);
  responseCache.set(cacheKey, { expires: now + CACHE_TTL_MS, promise });
  promise.catch(() => { if (responseCache.get(cacheKey)?.promise === promise) responseCache.delete(cacheKey); });
  return promise;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function cricketSeriesList(offset = 0) {
  return cricketGet<{ data?: unknown[] }>("/series", { offset: String(offset) });
}

export function cricketSeriesInfo(seriesId: string) {
  if (!UUID.test(seriesId)) throw new Error("Invalid cricket series ID.");
  return cricketGet<{ data?: { info?: unknown; matchList?: unknown[] } }>("/series_info", { id: seriesId });
}

export function cricketMatchInfo(matchId: string) {
  if (!UUID.test(matchId)) throw new Error("Invalid cricket match ID.");
  return cricketGet<{ data?: unknown }>("/match_info", { id: matchId });
}

/** Pure: the featured series in a series list page (id, name, priority and runs line). */
export function featuredCricketSeries(raw: unknown): Array<{ id: string; name: string; priority: number; runsLine: number }> {
  const list = asRecord(raw)?.data;
  if (!Array.isArray(list)) return [];
  const result: Array<{ id: string; name: string; priority: number; runsLine: number }> = [];
  for (const item of list) {
    const series = asRecord(item);
    const id = series?.id, name = series?.name;
    if (typeof id !== "string" || !UUID.test(id) || typeof name !== "string") continue;
    if (/women|\bu19\b|under-?19|\ba\b team|emerging/i.test(name)) continue;
    const t20 = series?.t20;
    if (typeof t20 === "number" && t20 === 0) continue;
    const featured = FEATURED_SERIES.find((entry) => entry.pattern.test(name));
    if (!featured || featured.priority < 0) continue;
    result.push({ id, name: name.trim(), priority: featured.priority, runsLine: featured.runsLine });
  }
  return result;
}

function matchTime(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/** Pure: one upcoming T20 match of a featured series, or null. */
export function parseCricketMatch(raw: unknown, series: { name: string; priority: number; runsLine: number }): ExtraFixture | null {
  const match = asRecord(raw);
  if (!match) return null;
  const id = match.id;
  if (typeof id !== "string" || !UUID.test(id)) return null;
  if (String(match.matchType ?? "").toLowerCase() !== "t20") return null;
  if (match.matchStarted === true || match.matchEnded === true) return null;
  const start = matchTime(match.dateTimeGMT);
  if (start === null) return null;
  const teams = match.teams;
  if (!Array.isArray(teams) || teams.length !== 2 || typeof teams[0] !== "string" || typeof teams[1] !== "string") return null;
  if (!teams[0].trim() || !teams[1].trim() || /\btbc\b|\btba\b|\bqualifier\b/i.test(`${teams[0]} ${teams[1]}`)) return null;
  return {
    id: numericIdFrom(id.toLowerCase()),
    kickoff: new Date(start).toISOString(),
    competitionName: series.name.slice(0, 80),
    home: plainTeam(teams[0]),
    away: plainTeam(teams[1]),
    priority: series.priority,
    query: { externalId: id.toLowerCase() },
    format: `t20:${series.runsLine}`,
  };
}

/** Pure: the line for a cricket market, from the match format and its competition. Null when unknown. */
export function cricketLine(metric: string, fixture: Pick<ExtraFixture, "format">): number | null {
  const [format, runs] = (fixture.format ?? "").split(":");
  if (format !== "t20") return null;
  if (metric === "home_runs") {
    const line = Number(runs);
    return Number.isFinite(line) && line > 0 ? line : null;
  }
  if (metric === "total_wickets") return TOTAL_WICKETS_LINE;
  return null;
}

/**
 * Pure: the result of a finished match (match_info). The first team named in the match ("home") is the one the
 * question is about. winner_side: 1 when it won, -1 when the other team won, 0 for a tie or no result (refunded; a
 * super over decides a tie, and its winner counts). home_runs: its total in its main innings. total_wickets: every wicket
 * that fell in the match. Null until the match has ended.
 */
export function cricketMetricValue(raw: unknown, metric: string): number | null {
  const root = asRecord(raw);
  const match = asRecord(root?.data) ?? root;
  if (!match || match.matchEnded !== true) return null;
  const teams = match.teams;
  if (!Array.isArray(teams) || teams.length !== 2) return null;
  const home = String(teams[0]).trim().toLowerCase(), away = String(teams[1]).trim().toLowerCase();
  if (metric === "winner_side") {
    const winner = typeof match.matchWinner === "string" ? match.matchWinner.trim().toLowerCase() : "";
    if (winner === home) return 1;
    if (winner === away) return -1;
    return /no result|abandoned|tied|\btie\b|draw/i.test(String(match.status ?? "")) ? 0 : null;
  }
  const innings = Array.isArray(match.score) ? match.score.map(asRecord).filter((item): item is Record<string, unknown> => item !== null) : [];
  if (innings.length === 0) return null;
  if (metric === "total_wickets") {
    let total = 0;
    for (const inning of innings) {
      if (/super/i.test(String(inning.inning ?? ""))) continue;
      if (typeof inning.w !== "number" || !Number.isInteger(inning.w) || inning.w < 0) return null;
      total += inning.w;
    }
    return total;
  }
  if (metric === "home_runs") {
    // Its main innings only (a super over is not counted).
    const own = innings.find((inning) => String(inning.inning ?? "").trim().toLowerCase().startsWith(home) && !/super/i.test(String(inning.inning)));
    if (!own || typeof own.r !== "number" || !Number.isInteger(own.r) || own.r < 0) return null;
    return own.r;
  }
  return null;
}
