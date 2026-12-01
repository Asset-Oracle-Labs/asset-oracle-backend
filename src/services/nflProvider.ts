import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";

/**
 * NFL games from API-Sports American Football (v1.american-football.api-sports.io). Free plan: 100 requests a day,
 * 10 a minute, reset at 00:00 UTC. The key is the same API-Sports account key (API_FOOTBALL_API_KEY); American
 * Football must be switched on for it in the API-Sports dashboard. The key never appears in a stored URL.
 *
 * To stay inside the free plan:
 *  - one request lists the whole NFL season (league 1), so the generator needs a single call per run;
 *  - one request returns all 32 teams' standings, used for every points line in a run;
 *  - evidence reads one game per request, and identical requests within two minutes share one response;
 *  - requests from one process are spaced 7 seconds apart (under 10 a minute).
 */
const BASE_URL = "https://v1.american-football.api-sports.io";
/** NFL in API-Sports American Football (NCAA is 2). */
export const NFL_LEAGUE_ID = 1;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5_000_000;
const MIN_REQUEST_SPACING_MS = 7_000;
const CACHE_TTL_MS = 120_000;

let nextRequestSlot = 0;

async function waitForRequestSlot(): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, nextRequestSlot);
  nextRequestSlot = start + MIN_REQUEST_SPACING_MS;
  if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** API-Sports answers HTTP 200 with an `errors` field for a bad key, a used-up day or a plan limit. */
function apiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const errors = (body as { errors?: unknown }).errors;
  if (Array.isArray(errors)) return errors.length > 0 ? errors.map(String).join("; ") : null;
  if (errors && typeof errors === "object") {
    const entries = Object.values(errors as Record<string, unknown>).map(String);
    return entries.length > 0 ? entries.join("; ") : null;
  }
  return null;
}

async function fetchNfl<T>(url: URL): Promise<DataSourceResult<T>> {
  const key = process.env.API_FOOTBALL_API_KEY?.trim();
  if (!key) throw new Error("API_FOOTBALL_API_KEY is required for NFL markets (API-Sports American Football).");
  let lastError: unknown;
  for (let attempt = 0; attempt <= 1; attempt++) {
    await waitForRequestSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", "x-apisports-key": key },
        signal: controller.signal,
      });
      if (response.status === 429) throw new ProviderRateLimitError("api-american-football");
      if (response.status >= 500 && attempt < 1) {
        lastError = new Error(`api-american-football returned HTTP ${response.status}.`);
        continue;
      }
      if (!response.ok) throw new Error(`api-american-football returned HTTP ${response.status}.`);
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error("api-american-football response exceeded the 5 MB limit.");
      let data: T;
      try { data = JSON.parse(body) as T; } catch { throw new Error("api-american-football returned an invalid JSON response."); }
      const apiError = apiErrorMessage(data);
      if (apiError) {
        if (/rate|limit|quota|request/i.test(apiError)) throw new ProviderRateLimitError("api-american-football");
        throw new Error(`api-american-football refused the request: ${apiError.slice(0, 200)}`);
      }
      return {
        provider: "api-american-football",
        sourceUrl: url.toString(),
        retrievedAt: new Date().toISOString(),
        contentHash: createHash("sha256").update(body).digest("hex"),
        data,
      };
    } catch (error) {
      if (error instanceof ProviderRateLimitError) throw error;
      const retryable = error instanceof TypeError ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
      if (!retryable || attempt >= 1) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new Error(`api-american-football request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
        }
        throw error;
      }
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("api-american-football request failed.");
}

const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

/** Identical requests within CACHE_TTL_MS share one response; a failed request is never cached. */
function nflGet<T>(url: URL): Promise<DataSourceResult<T>> {
  const now = Date.now();
  for (const [cachedKey, entry] of responseCache) {
    if (entry.expires <= now) responseCache.delete(cachedKey);
  }
  const cacheKey = url.toString();
  const hit = responseCache.get(cacheKey);
  if (hit) return hit.promise as Promise<DataSourceResult<T>>;
  const promise = fetchNfl<T>(url);
  responseCache.set(cacheKey, { expires: now + CACHE_TTL_MS, promise });
  promise.catch(() => {
    if (responseCache.get(cacheKey)?.promise === promise) responseCache.delete(cacheKey);
  });
  return promise;
}

/** Every game of one NFL season (named by its starting year: the 2026 season runs into early 2027): one request. */
export function nflSeasonGames(season: number) {
  if (!Number.isInteger(season) || season < 2015 || season > 2100) throw new Error("Invalid NFL season.");
  const url = new URL(`${BASE_URL}/games`);
  url.searchParams.set("league", String(NFL_LEAGUE_ID));
  url.searchParams.set("season", String(season));
  return nflGet<{ response?: unknown[] }>(url);
}

/** Every NFL game on one UTC date: one request (Asset Oracle Data results). */
export function nflGamesOnDate(date: string) {
  if (!validDate(date)) throw new Error("Invalid NFL date.");
  const url = new URL(`${BASE_URL}/games`);
  url.searchParams.set("league", String(NFL_LEAGUE_ID));
  url.searchParams.set("date", date);
  return nflGet<{ response?: unknown[] }>(url);
}

/** One game, used as the evidence for its markets. */
export function nflGame(gameId: number) {
  if (!Number.isInteger(gameId) || gameId < 1) throw new Error("Invalid NFL game ID.");
  const url = new URL(`${BASE_URL}/games`);
  url.searchParams.set("id", String(gameId));
  return nflGet<{ response?: unknown[] }>(url);
}

/** All 32 teams' standings for a season (games, points for and against): one request sets every points line. */
export function nflStandings(season: number) {
  if (!Number.isInteger(season) || season < 2015 || season > 2100) throw new Error("Invalid NFL season.");
  const url = new URL(`${BASE_URL}/standings`);
  url.searchParams.set("league", String(NFL_LEAGUE_ID));
  url.searchParams.set("season", String(season));
  return nflGet<{ response?: unknown[] }>(url);
}
