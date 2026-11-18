import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";

/**
 * NBA games from API-Sports (free plan: 100 requests a day, about 10 a minute). The key is read from
 * API_FOOTBALL_API_KEY (the same API-Sports key used for football) and never appears in a stored URL.
 *
 * To protect the daily allowance: one request lists every game of a date, so a whole slate costs a single
 * call; requests from one process are spaced out; and an identical request made within two minutes shares
 * one response.
 */
const BASE_URL = "https://v2.nba.api-sports.io";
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

async function fetchNba<T>(url: URL): Promise<DataSourceResult<T>> {
  const key = process.env.API_FOOTBALL_API_KEY?.trim();
  if (!key) throw new Error("API_FOOTBALL_API_KEY is required for NBA markets.");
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
      if (response.status === 429) throw new ProviderRateLimitError("api-nba");
      if (response.status >= 500 && attempt < 1) {
        lastError = new Error(`api-nba returned HTTP ${response.status}.`);
        continue;
      }
      if (!response.ok) throw new Error(`api-nba returned HTTP ${response.status}.`);
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error("api-nba response exceeded the 5 MB limit.");
      let data: T;
      try { data = JSON.parse(body) as T; } catch { throw new Error("api-nba returned an invalid JSON response."); }
      const apiError = apiErrorMessage(data);
      if (apiError) {
        if (/rate|limit|quota|request/i.test(apiError)) throw new ProviderRateLimitError("api-nba");
        throw new Error(`api-nba refused the request: ${apiError.slice(0, 200)}`);
      }
      return {
        provider: "api-nba",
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
          throw new Error(`api-nba request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
        }
        throw error;
      }
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("api-nba request failed.");
}

const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

/** Identical requests within CACHE_TTL_MS share one response; a failed request is never cached. */
function nbaGet<T>(url: URL): Promise<DataSourceResult<T>> {
  const now = Date.now();
  for (const [cachedKey, entry] of responseCache) {
    if (entry.expires <= now) responseCache.delete(cachedKey);
  }
  const cacheKey = url.toString();
  const hit = responseCache.get(cacheKey);
  if (hit) return hit.promise as Promise<DataSourceResult<T>>;
  const promise = fetchNba<T>(url);
  responseCache.set(cacheKey, { expires: now + CACHE_TTL_MS, promise });
  promise.catch(() => {
    if (responseCache.get(cacheKey)?.promise === promise) responseCache.delete(cacheKey);
  });
  return promise;
}

/** Every NBA game starting on one UTC date: one request for the whole slate. */
export function nbaGamesOnDate(date: string) {
  if (!validDate(date)) throw new Error("Invalid api-nba date.");
  const url = new URL(`${BASE_URL}/games`);
  url.searchParams.set("date", date);
  return nbaGet<{ response?: unknown[] }>(url);
}

/** One game, used as the evidence for its markets. */
export function nbaGame(gameId: number) {
  if (!Number.isInteger(gameId) || gameId < 1) throw new Error("Invalid api-nba game ID.");
  const url = new URL(`${BASE_URL}/games`);
  url.searchParams.set("id", String(gameId));
  return nbaGet<{ response?: unknown[] }>(url);
}

/** One team's season totals (games played and points scored), used to set a game's points line. */
export function nbaTeamSeasonStats(teamId: number, season: number) {
  if (!Number.isInteger(teamId) || teamId < 1) throw new Error("Invalid api-nba team ID.");
  if (!Number.isInteger(season) || season < 2015 || season > 2100) throw new Error("Invalid api-nba season.");
  const url = new URL(`${BASE_URL}/teams/statistics`);
  url.searchParams.set("id", String(teamId));
  url.searchParams.set("season", String(season));
  return nbaGet<unknown>(url);
}
