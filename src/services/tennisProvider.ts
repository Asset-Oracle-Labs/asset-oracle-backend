import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";

/**
 * Tennis matches from the Live Tennis API (livetennisapi.com), FREE plan: 1,000 requests a day, 30 a minute.
 * The key is read from LIVETENNISAPI_KEY and sent as a Bearer token; it never appears in a stored URL.
 *
 * Only endpoints included in the free plan are used:
 *  - GET /matches?status=upcoming (the schedule markets are made from), filtered by tour and date;
 *  - GET /matches/{id} (one match, including a completed one: the evidence a market settles on).
 * Listing completed matches (status=completed) needs a paid tier, so it is never called.
 *
 * Requests from one process are spaced 2.5 seconds apart (24 a minute), and an identical request within two
 * minutes shares one response.
 */
const BASE_URL = "https://api.livetennisapi.com/api/public/v1";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5_000_000;
const MIN_REQUEST_SPACING_MS = 2_500;
const CACHE_TTL_MS = 120_000;
const PROVIDER = "livetennisapi";
/** The most matches one list request returns (the API allows 1 to 200). */
export const TENNIS_PAGE_LIMIT = 200;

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

async function fetchTennis<T>(url: URL): Promise<DataSourceResult<T>> {
  const key = process.env.LIVETENNISAPI_KEY?.trim();
  if (!key) throw new Error("LIVETENNISAPI_KEY is required for tennis markets (Live Tennis API, free key).");
  let lastError: unknown;
  for (let attempt = 0; attempt <= 1; attempt++) {
    await waitForRequestSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", authorization: `Bearer ${key}` },
        signal: controller.signal,
      });
      if (response.status === 429) throw new ProviderRateLimitError(PROVIDER);
      if (response.status === 403) {
        // The free plan does not include this request (for example listing completed matches). Never retried.
        throw new Error("livetennisapi refused the request: it is not included in the free plan (upgrade_required).");
      }
      if (response.status === 401) throw new Error("livetennisapi rejected the key (401). Check LIVETENNISAPI_KEY.");
      if (response.status >= 500 && attempt < 1) {
        lastError = new Error(`livetennisapi returned HTTP ${response.status}.`);
        continue;
      }
      if (!response.ok) throw new Error(`livetennisapi returned HTTP ${response.status}.`);
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error("livetennisapi response exceeded the 5 MB limit.");
      let data: T;
      try { data = JSON.parse(body) as T; } catch { throw new Error("livetennisapi returned an invalid JSON response."); }
      return {
        provider: PROVIDER,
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
          throw new Error(`livetennisapi request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
        }
        throw error;
      }
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("livetennisapi request failed.");
}

const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

/** Identical requests within CACHE_TTL_MS share one response; a failed request is never cached. */
function tennisGet<T>(url: URL): Promise<DataSourceResult<T>> {
  const now = Date.now();
  for (const [cachedKey, entry] of responseCache) {
    if (entry.expires <= now) responseCache.delete(cachedKey);
  }
  const cacheKey = url.toString();
  const hit = responseCache.get(cacheKey);
  if (hit) return hit.promise as Promise<DataSourceResult<T>>;
  const promise = fetchTennis<T>(url);
  responseCache.set(cacheKey, { expires: now + CACHE_TTL_MS, promise });
  promise.catch(() => {
    if (responseCache.get(cacheKey)?.promise === promise) responseCache.delete(cacheKey);
  });
  return promise;
}

/** Upcoming matches of one tour ("atp" or "wta") played between two UTC dates: one page, up to 200 matches. */
export function tennisUpcomingMatches(tour: "atp" | "wta", from: string, to: string, offset = 0) {
  if (!validDate(from) || !validDate(to) || to < from) throw new Error("Invalid tennis date range.");
  if (!Number.isInteger(offset) || offset < 0 || offset > 2000) throw new Error("Invalid tennis page offset.");
  const url = new URL(`${BASE_URL}/matches`);
  url.searchParams.set("status", "upcoming");
  url.searchParams.set("tour", tour);
  url.searchParams.set("from", from);
  url.searchParams.set("to", to);
  url.searchParams.set("limit", String(TENNIS_PAGE_LIMIT));
  if (offset > 0) url.searchParams.set("offset", String(offset));
  return tennisGet<{ data?: unknown[]; meta?: { has_more?: boolean | null } }>(url);
}

/** One match (free on any plan, including a completed match): the evidence its markets settle on. */
export function tennisMatch(matchId: number) {
  if (!Number.isInteger(matchId) || matchId < 1) throw new Error("Invalid tennis match ID.");
  return tennisGet<unknown>(new URL(`${BASE_URL}/matches/${matchId}`));
}
