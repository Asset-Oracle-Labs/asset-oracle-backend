import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";
import { FOOTBALL_DATA_COMPETITION_CODES } from "./footballDataMatches.js";

/**
 * football-data.org (free plan: 10 requests a minute, key in the X-Auth-Token header).
 * The key is read from FOOTBALL_DATA_API_KEY and never appears in a stored URL.
 *
 * To stay well inside the free plan, requests from one process are spaced out to 8 a minute (20%
 * headroom), and an identical request made within two minutes shares one response. Several markets
 * about the same match therefore cost a single lookup.
 */
const BASE_URL = "https://api.football-data.org/v4";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5_000_000;
const MIN_REQUEST_SPACING_MS = 7_500;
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

async function fetchFootballData<T>(url: URL): Promise<DataSourceResult<T>> {
  const token = process.env.FOOTBALL_DATA_API_KEY?.trim();
  if (!token) throw new Error("FOOTBALL_DATA_API_KEY is required.");
  let lastError: unknown;
  for (let attempt = 0; attempt <= 1; attempt++) {
    await waitForRequestSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", "X-Auth-Token": token },
        signal: controller.signal,
      });
      if (response.status === 429) throw new ProviderRateLimitError("football-data");
      if (response.status >= 500 && attempt < 1) {
        lastError = new Error(`football-data returned HTTP ${response.status}.`);
        continue;
      }
      if (!response.ok) throw new Error(`football-data returned HTTP ${response.status}.`);
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error("football-data response exceeded the 5 MB limit.");
      let data: T;
      try { data = JSON.parse(body) as T; } catch { throw new Error("football-data returned an invalid JSON response."); }
      return {
        provider: "football-data",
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
          throw new Error(`football-data request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
        }
        throw error;
      }
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("football-data request failed.");
}

const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

/** Identical requests within CACHE_TTL_MS share one response; a failed request is never cached. */
function footballDataGet<T>(url: URL): Promise<DataSourceResult<T>> {
  const now = Date.now();
  for (const [cachedKey, entry] of responseCache) {
    if (entry.expires <= now) responseCache.delete(cachedKey);
  }
  const key = url.toString();
  const hit = responseCache.get(key);
  if (hit) return hit.promise as Promise<DataSourceResult<T>>;
  const promise = fetchFootballData<T>(url);
  responseCache.set(key, { expires: now + CACHE_TTL_MS, promise });
  promise.catch(() => {
    if (responseCache.get(key)?.promise === promise) responseCache.delete(key);
  });
  return promise;
}

/** All matches of the chosen competitions between two UTC dates (inclusive): one request for all of them. */
export function footballDataMatchesBetween(competitions: readonly string[], dateFrom: string, dateTo: string) {
  const allowed = new Set<string>(FOOTBALL_DATA_COMPETITION_CODES);
  if (competitions.length < 1 || competitions.length > 12 || competitions.some((code) => !allowed.has(code))) {
    throw new Error("Invalid football-data competition list.");
  }
  if (!validDate(dateFrom) || !validDate(dateTo) || dateFrom > dateTo) throw new Error("Invalid football-data date range.");
  const url = new URL(`${BASE_URL}/matches`);
  url.searchParams.set("competitions", [...new Set(competitions)].join(","));
  url.searchParams.set("dateFrom", dateFrom);
  url.searchParams.set("dateTo", dateTo);
  return footballDataGet<{ matches?: unknown[] }>(url);
}

/** One match, used as the evidence for its markets. */
export function footballDataMatch(matchId: number) {
  if (!Number.isInteger(matchId) || matchId < 1) throw new Error("Invalid football-data match ID.");
  return footballDataGet<unknown>(new URL(`${BASE_URL}/matches/${matchId}`));
}
