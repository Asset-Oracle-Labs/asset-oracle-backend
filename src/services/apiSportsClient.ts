import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";

/**
 * A small client for one API-Sports API (MMA, Rugby and later others), on the same free account as NBA and NFL
 * (API_FOOTBALL_API_KEY). Each API has its own free allowance of 100 requests a day. The key never appears in a
 * stored URL. Requests are spaced 7 seconds apart (under 10 a minute) and an identical request within two minutes
 * shares one response, as for NBA and NFL. Only date and id requests are used: the free plan refuses whole
 * current-season requests but answers by date.
 */
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5_000_000;
const MIN_REQUEST_SPACING_MS = 7_000;
const CACHE_TTL_MS = 120_000;

/** API-Sports answers HTTP 200 with an `errors` field for a bad key, a used-up day or a plan limit. */
export function apiSportsErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const errors = (body as { errors?: unknown }).errors;
  if (Array.isArray(errors)) return errors.length > 0 ? errors.map(String).join("; ") : null;
  if (errors && typeof errors === "object") {
    const entries = Object.values(errors as Record<string, unknown>).map(String);
    return entries.length > 0 ? entries.join("; ") : null;
  }
  return null;
}

export function validIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export type ApiSportsClient = {
  provider: string;
  get<T>(path: string, params: Record<string, string>): Promise<DataSourceResult<T>>;
};

export function createApiSportsClient(provider: string, baseUrl: string, label: string): ApiSportsClient {
  let nextRequestSlot = 0;
  const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

  async function waitForRequestSlot(): Promise<void> {
    const now = Date.now();
    const start = Math.max(now, nextRequestSlot);
    nextRequestSlot = start + MIN_REQUEST_SPACING_MS;
    if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
  }

  async function fetchOnce<T>(url: URL): Promise<DataSourceResult<T>> {
    const key = process.env.API_FOOTBALL_API_KEY?.trim();
    if (!key) throw new Error(`API_FOOTBALL_API_KEY is required for ${label} markets (API-Sports).`);
    let lastError: unknown;
    for (let attempt = 0; attempt <= 1; attempt++) {
      await waitForRequestSlot();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(url, { headers: { accept: "application/json", "x-apisports-key": key }, signal: controller.signal });
        if (response.status === 429) throw new ProviderRateLimitError(provider);
        if (response.status >= 500 && attempt < 1) {
          lastError = new Error(`${provider} returned HTTP ${response.status}.`);
          continue;
        }
        if (!response.ok) throw new Error(`${provider} returned HTTP ${response.status}.`);
        const body = await response.text();
        if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error(`${provider} response exceeded the 5 MB limit.`);
        let data: T;
        try { data = JSON.parse(body) as T; } catch { throw new Error(`${provider} returned an invalid JSON response.`); }
        const apiError = apiSportsErrorMessage(data);
        if (apiError) {
          if (/rate|limit|quota|request/i.test(apiError)) throw new ProviderRateLimitError(provider);
          throw new Error(`${provider} refused the request: ${apiError.slice(0, 200)}`);
        }
        return {
          provider,
          sourceUrl: url.toString(),
          retrievedAt: new Date().toISOString(),
          contentHash: createHash("sha256").update(body).digest("hex"),
          data,
        };
      } catch (error) {
        if (error instanceof ProviderRateLimitError) throw error;
        const timedOut = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
        if (!(error instanceof TypeError || timedOut) || attempt >= 1) {
          if (timedOut) throw new Error(`${provider} request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
          throw error;
        }
        lastError = error;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`${provider} request failed.`);
  }

  return {
    provider,
    get<T>(path: string, params: Record<string, string>): Promise<DataSourceResult<T>> {
      const url = new URL(`${baseUrl}${path}`);
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
      const now = Date.now();
      for (const [cachedKey, entry] of responseCache) if (entry.expires <= now) responseCache.delete(cachedKey);
      const cacheKey = url.toString();
      const hit = responseCache.get(cacheKey);
      if (hit) return hit.promise as Promise<DataSourceResult<T>>;
      const promise = fetchOnce<T>(url);
      responseCache.set(cacheKey, { expires: now + CACHE_TTL_MS, promise });
      promise.catch(() => { if (responseCache.get(cacheKey)?.promise === promise) responseCache.delete(cacheKey); });
      return promise;
    },
  };
}
