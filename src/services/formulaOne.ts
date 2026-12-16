import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";
import { asRecord, numericIdFrom, plainTeam, type ExtraFixture } from "./extraSports.js";

/**
 * Formula 1 from Jolpica F1 (api.jolpi.ca, the open successor of the Ergast API): free, no key, fair use (a few
 * requests a second). Per generator run: the season schedule and the driver and constructor standings (three
 * requests). Each market reads the race result once (one request, shared by the race's markets).
 *
 * Markets per race (owner, 16 Dec 2026): will one of the top three drivers win it; will the next three drivers finish
 * on the podium; will the leading constructor finish ahead of the second (their best-placed cars).
 */
export const F1_SOURCE = "jolpica-f1";
export const F1_METRICS = ["driver_win", "driver_podium", "constructor_ahead"] as const;
const BASE_URL = "https://api.jolpi.ca/ergast/f1";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5_000_000;
const MIN_REQUEST_SPACING_MS = 1_000;
const CACHE_TTL_MS = 120_000;

let nextRequestSlot = 0;
const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

async function fetchF1<T>(path: string): Promise<DataSourceResult<T>> {
  const now = Date.now();
  const start = Math.max(now, nextRequestSlot);
  nextRequestSlot = start + MIN_REQUEST_SPACING_MS;
  if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
  const url = new URL(`${BASE_URL}${path}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: controller.signal });
    if (response.status === 429) throw new ProviderRateLimitError(F1_SOURCE);
    if (!response.ok) throw new Error(`${F1_SOURCE} returned HTTP ${response.status}.`);
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error(`${F1_SOURCE} response exceeded the 5 MB limit.`);
    let data: T;
    try { data = JSON.parse(body) as T; } catch { throw new Error(`${F1_SOURCE} returned an invalid JSON response.`); }
    return { provider: F1_SOURCE, sourceUrl: url.toString(), retrievedAt: new Date().toISOString(), contentHash: createHash("sha256").update(body).digest("hex"), data };
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error(`${F1_SOURCE} request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function f1Get<T>(path: string): Promise<DataSourceResult<T>> {
  const now = Date.now();
  for (const [cachedKey, entry] of responseCache) if (entry.expires <= now) responseCache.delete(cachedKey);
  const hit = responseCache.get(path);
  if (hit) return hit.promise as Promise<DataSourceResult<T>>;
  const promise = fetchF1<T>(path);
  responseCache.set(path, { expires: now + CACHE_TTL_MS, promise });
  promise.catch(() => { if (responseCache.get(path)?.promise === promise) responseCache.delete(path); });
  return promise;
}

function validSeason(season: number): boolean {
  return Number.isInteger(season) && season >= 1950 && season <= 2100;
}

export function f1Schedule(season: number) {
  if (!validSeason(season)) throw new Error("Invalid F1 season.");
  return f1Get<unknown>(`/${season}.json`);
}

export function f1DriverStandings(season: number) {
  if (!validSeason(season)) throw new Error("Invalid F1 season.");
  return f1Get<unknown>(`/${season}/driverStandings.json`);
}

export function f1ConstructorStandings(season: number) {
  if (!validSeason(season)) throw new Error("Invalid F1 season.");
  return f1Get<unknown>(`/${season}/constructorStandings.json`);
}

export function f1RaceResults(season: number, round: number) {
  if (!validSeason(season) || !Number.isInteger(round) || round < 1 || round > 40) throw new Error("Invalid F1 race.");
  return f1Get<unknown>(`/${season}/${round}/results.json`);
}

const SLUG = /^[a-z0-9_]{1,60}$/;

export type F1Race = { season: number; round: number; name: string; start: number };
export type F1Driver = { id: string; name: string; constructorId: string | null };
export type F1Constructor = { id: string; name: string };

function mrData(raw: unknown): Record<string, unknown> | null {
  return asRecord(asRecord(raw)?.MRData);
}

/** Pure: the races of a season with their start time (UTC). */
export function parseF1Schedule(raw: unknown): F1Race[] {
  const races = asRecord(mrData(raw)?.RaceTable)?.Races;
  if (!Array.isArray(races)) return [];
  const result: F1Race[] = [];
  for (const item of races) {
    const race = asRecord(item);
    const season = Number(race?.season), round = Number(race?.round);
    const name = typeof race?.raceName === "string" ? race.raceName.trim() : "";
    const date = typeof race?.date === "string" ? race.date : "";
    const time = typeof race?.time === "string" && race.time ? race.time : "";
    if (!validSeason(season) || !Number.isInteger(round) || round < 1 || !name || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !time) continue;
    const start = Date.parse(`${date}T${time.endsWith("Z") ? time : `${time}Z`}`);
    if (!Number.isFinite(start)) continue;
    result.push({ season, round, name, start });
  }
  return result;
}

/** Pure: drivers in championship order. */
export function parseF1DriverStandings(raw: unknown): F1Driver[] {
  const lists = asRecord(mrData(raw)?.StandingsTable)?.StandingsLists;
  const standings = Array.isArray(lists) ? asRecord(lists[0])?.DriverStandings : null;
  if (!Array.isArray(standings)) return [];
  const result: F1Driver[] = [];
  for (const item of standings) {
    const entry = asRecord(item);
    const driver = asRecord(entry?.Driver);
    const id = driver?.driverId;
    if (typeof id !== "string" || !SLUG.test(id)) continue;
    const name = `${String(driver?.givenName ?? "").trim()} ${String(driver?.familyName ?? "").trim()}`.trim();
    if (!name) continue;
    const constructors = entry?.Constructors;
    const constructorId = Array.isArray(constructors) ? asRecord(constructors[constructors.length - 1])?.constructorId : null;
    result.push({ id, name, constructorId: typeof constructorId === "string" && SLUG.test(constructorId) ? constructorId : null });
  }
  return result;
}

/** Pure: constructors in championship order. */
export function parseF1ConstructorStandings(raw: unknown): F1Constructor[] {
  const lists = asRecord(mrData(raw)?.StandingsTable)?.StandingsLists;
  const standings = Array.isArray(lists) ? asRecord(lists[0])?.ConstructorStandings : null;
  if (!Array.isArray(standings)) return [];
  const result: F1Constructor[] = [];
  for (const item of standings) {
    const constructor = asRecord(asRecord(item)?.Constructor);
    const id = constructor?.constructorId, name = constructor?.name;
    if (typeof id === "string" && SLUG.test(id) && typeof name === "string" && name.trim()) result.push({ id, name: name.trim() });
  }
  return result;
}

/**
 * Pure: the fixtures one template makes for one race. driver_win: the top three drivers; driver_podium: the next
 * three; constructor_ahead: the leading constructor against the second. The fixture ID is unique per race and subject.
 */
export function f1Fixtures(metric: string, race: F1Race, drivers: readonly F1Driver[], constructors: readonly F1Constructor[]): ExtraFixture[] {
  const base = { kickoff: new Date(race.start).toISOString(), competitionName: race.name.slice(0, 80) };
  if (metric === "driver_win" || metric === "driver_podium") {
    const chosen = metric === "driver_win" ? drivers.slice(0, 3) : drivers.slice(3, 6);
    return chosen.map((driver, index) => ({
      ...base,
      id: numericIdFrom(`${race.season}:${race.round}:${metric}:${driver.id}`),
      home: plainTeam(driver.name),
      away: plainTeam("the field"),
      priority: 10 - index,
      query: { season: race.season, round: race.round, driverId: driver.id },
    }));
  }
  if (metric === "constructor_ahead" && constructors.length >= 2) {
    const [first, second] = constructors;
    return [{
      ...base,
      id: numericIdFrom(`${race.season}:${race.round}:${metric}:${first!.id}:${second!.id}`),
      home: plainTeam(first!.name),
      away: plainTeam(second!.name),
      priority: 10,
      query: { season: race.season, round: race.round, constructorId: first!.id, versusConstructorId: second!.id },
    }];
  }
  return [];
}

/**
 * Pure: a race result. driver_win is 1 if the driver won, else 0; driver_podium is 1 for a top-three finish. A driver
 * missing from the classification (did not start) counts as 0. constructor_ahead is 1 if the constructor's best car
 * finished ahead of the other's best car, 0 if behind. Null until the race has a result.
 */
export function f1MetricValue(raw: unknown, metric: string, query: Record<string, unknown>): number | null {
  const races = asRecord(mrData(raw)?.RaceTable)?.Races;
  const race = Array.isArray(races) && races.length === 1 ? asRecord(races[0]) : null;
  const results = race?.Results;
  if (!Array.isArray(results) || results.length < 10) return null;
  const rows = results.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
  const position = (row: Record<string, unknown>) => {
    const value = Number(row.position);
    return Number.isInteger(value) && value > 0 ? value : null;
  };
  if (metric === "driver_win" || metric === "driver_podium") {
    const row = rows.find((item) => asRecord(item.Driver)?.driverId === query.driverId);
    if (!row) return 0;
    const place = position(row);
    if (place === null) return null;
    return metric === "driver_win" ? (place === 1 ? 1 : 0) : (place <= 3 ? 1 : 0);
  }
  if (metric === "constructor_ahead") {
    const best = (constructorId: unknown) => {
      const places = rows.filter((item) => asRecord(item.Constructor)?.constructorId === constructorId).map(position).filter((value): value is number => value !== null);
      return places.length ? Math.min(...places) : null;
    };
    const mine = best(query.constructorId), theirs = best(query.versusConstructorId);
    if (mine === null || theirs === null) return null;
    return mine < theirs ? 1 : 0;
  }
  return null;
}
