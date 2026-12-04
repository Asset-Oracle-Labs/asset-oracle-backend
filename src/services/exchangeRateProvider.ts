import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * Daily currency rates from ExchangeRate-API (free plan: one update every 24 hours, about 1,500 requests a month).
 * One request returns every currency for a base, so a run needs at most one call per base currency.
 * The API key is part of the request address, so it is never kept in the stored source URL.
 */

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2_000_000;
/** The free plan refreshes once a day; a reading older than this is treated as stale. */
const MAX_RATE_AGE_MS = 36 * 60 * 60 * 1000;
const CURRENCY_CODE = /^[A-Z]{3}$/;

export type ExchangeRateReading = {
  rate: number;
  base_code: string;
  quote_code: string;
  provider_last_update: string;
};

/** Pure: read one currency pair from an ExchangeRate-API /latest response. */
export function parseExchangeRate(body: unknown, base: string, quote: string, now: number = Date.now()): ExchangeRateReading {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : null;
  if (!record || record.result !== "success") {
    const reason = typeof record?.["error-type"] === "string" && /^[a-z-]{1,40}$/.test(record["error-type"] as string)
      ? ` (${record["error-type"]})` : "";
    throw new Error(`ExchangeRate-API did not return a successful result${reason}.`);
  }
  if (typeof record.base_code === "string" && record.base_code !== base) {
    throw new Error("ExchangeRate-API returned rates for a different base currency.");
  }
  const rates = record.conversion_rates && typeof record.conversion_rates === "object"
    ? record.conversion_rates as Record<string, unknown> : null;
  const rate = Number(rates?.[quote]);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`ExchangeRate-API has no usable rate for ${base}/${quote}.`);
  const updatedMs = Number(record.time_last_update_unix) * 1000;
  if (!Number.isFinite(updatedMs)) throw new Error("ExchangeRate-API did not report when the rates were updated.");
  if (now - updatedMs > MAX_RATE_AGE_MS) throw new Error("ExchangeRate-API rates are older than 36 hours.");
  return { rate, base_code: base, quote_code: quote, provider_last_update: new Date(updatedMs).toISOString() };
}

function checkPair(base: string, quote: string): void {
  if (!CURRENCY_CODE.test(base) || !CURRENCY_CODE.test(quote)) throw new Error("Currency codes must be three upper-case letters.");
}

async function fetchLatest(base: string): Promise<{ body: unknown; text: string; retrievedAt: string; sourceUrl: string }> {
  const key = process.env.EXCHANGERATE_API_KEY?.trim();
  if (!key) throw new Error("EXCHANGERATE_API_KEY is required.");
  if (!/^[A-Za-z0-9]{8,64}$/.test(key)) throw new Error("EXCHANGERATE_API_KEY has an unexpected format.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`https://v6.exchangerate-api.com/v6/${key}/latest/${base}`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (response.status === 429) throw new Error("ExchangeRate-API rate limit reached (HTTP 429).");
    if (!response.ok && response.status >= 500) throw new Error(`ExchangeRate-API returned HTTP ${response.status}.`);
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("ExchangeRate-API response exceeded the size limit.");
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error("ExchangeRate-API returned an invalid JSON response."); }
    return {
      body,
      text,
      retrievedAt: new Date().toISOString(),
      sourceUrl: `https://v6.exchangerate-api.com/v6/[REDACTED]/latest/${base}`,
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error("ExchangeRate-API request timed out.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Evidence for one pair, in the same result shape the other providers use. */
export async function exchangeRateLatest(base: string, quote: string): Promise<DataSourceResult<ExchangeRateReading>> {
  checkPair(base, quote);
  const fetched = await fetchLatest(base);
  return {
    provider: "exchangerate",
    sourceUrl: fetched.sourceUrl,
    retrievedAt: fetched.retrievedAt,
    contentHash: createHash("sha256").update(fetched.text).digest("hex"),
    data: parseExchangeRate(fetched.body, base, quote),
  };
}

export type ExchangeRateSpotRequest = { id: string; base: string; quote: string };

/** Current rate per template, with one request per distinct base currency. Unreadable pairs are left out. */
export async function fetchExchangeRateSpots(requests: ExchangeRateSpotRequest[]): Promise<Map<string, number>> {
  const spots = new Map<string, number>();
  const bases = new Map<string, Awaited<ReturnType<typeof fetchLatest>> | null>();
  for (const request of requests) {
    try {
      checkPair(request.base, request.quote);
      if (!bases.has(request.base)) {
        try { bases.set(request.base, await fetchLatest(request.base)); }
        catch (error) {
          console.error(`Could not read ExchangeRate-API rates for ${request.base}:`, error instanceof Error ? error.message : "Unknown error");
          bases.set(request.base, null);
        }
      }
      const fetched = bases.get(request.base);
      if (fetched) spots.set(request.id, parseExchangeRate(fetched.body, request.base, request.quote).rate);
    } catch {
      // This template gets no current value and is skipped for the run.
    }
  }
  return spots;
}

/** Pure: every usable rate from a /latest response (three-letter codes, positive numbers). */
export function parseAllRates(body: unknown, base: string): { updatedAt: string; rates: Record<string, number> } {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : null;
  if (!record || record.result !== "success" || (typeof record.base_code === "string" && record.base_code !== base)) {
    throw new Error("ExchangeRate-API did not return a usable result.");
  }
  const raw = record.conversion_rates && typeof record.conversion_rates === "object" ? record.conversion_rates as Record<string, unknown> : {};
  const rates: Record<string, number> = {};
  for (const [code, value] of Object.entries(raw)) {
    const rate = Number(value);
    if (CURRENCY_CODE.test(code) && Number.isFinite(rate) && rate > 0) rates[code] = rate;
  }
  const updatedMs = Number(record.time_last_update_unix) * 1000;
  return { updatedAt: Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : new Date().toISOString(), rates };
}

const DISPLAY_CACHE_MS = 3 * 3_600_000;
let displayRates: { at: number; value: Promise<{ updatedAt: string; rates: Record<string, number> }> } | null = null;

/**
 * Every currency against the US dollar, for showing amounts in a visitor's own currency on the website (display
 * only; the API terms allow this with a credit). One request every three hours at most; the free plan updates daily.
 */
export function usdDisplayRates(now = Date.now()): Promise<{ updatedAt: string; rates: Record<string, number> }> {
  if (displayRates && now - displayRates.at < DISPLAY_CACHE_MS) return displayRates.value;
  const value = fetchLatest("USD").then((fetched) => parseAllRates(fetched.body, "USD"));
  displayRates = { at: now, value };
  value.catch(() => { if (displayRates?.value === value) displayRates = null; });
  return value;
}

/**
 * Second source for exchange rates (Milestone 3): Frankfurter, which republishes the European Central Bank's daily
 * reference rates (free, no key, with history). It covers the ECB's currencies only, so naira, cedi, shilling and
 * Egyptian pound pairs keep ExchangeRate-API alone. When both sources have the pair and they differ by more than
 * FRANKFURTER_MAX_DIFF, no evidence is recorded and the market goes to validators instead of settling automatically.
 */
export const FRANKFURTER_CURRENCIES = new Set([
  "AUD", "BGN", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "EUR", "GBP", "HKD", "HUF", "IDR", "ILS", "INR", "ISK", "JPY",
  "KRW", "MXN", "MYR", "NOK", "NZD", "PHP", "PLN", "RON", "SEK", "SGD", "THB", "TRY", "USD", "ZAR",
]);
export const FRANKFURTER_MAX_DIFF = 0.01;

export function frankfurterCovers(base: string, quote: string): boolean {
  return FRANKFURTER_CURRENCIES.has(base) && FRANKFURTER_CURRENCIES.has(quote) && base !== quote;
}

/** Pure: the rate in a Frankfurter response, or null. */
export function parseFrankfurterRate(body: unknown, base: string, quote: string): number | null {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : null;
  if (!record || record.base !== base) return null;
  const rates = record.rates && typeof record.rates === "object" ? record.rates as Record<string, unknown> : null;
  const rate = Number(rates?.[quote]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** Pure: true when two readings agree within the allowed difference. */
export function ratesAgree(primary: number, secondary: number, maxDiff: number = FRANKFURTER_MAX_DIFF): boolean {
  return Number.isFinite(primary) && Number.isFinite(secondary) && primary > 0 && secondary > 0
    && Math.abs(primary - secondary) / primary <= maxDiff;
}

/** Frankfurter's rate for the given UTC day (YYYY-MM-DD), or null when it cannot be read. Never throws. */
export async function frankfurterRate(base: string, quote: string, day: string): Promise<number | null> {
  checkPair(base, quote);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !frankfurterCovers(base, quote)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`https://api.frankfurter.app/${day}?from=${base}&to=${quote}`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > 100_000) return null;
    return parseFrankfurterRate(JSON.parse(text), base, quote);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
