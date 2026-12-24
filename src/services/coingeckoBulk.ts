import { createHash } from "node:crypto";
import { countProviderCall } from "./providerCallCounter.js";

const IMAGE_HOSTS = new Set(["assets.coingecko.com", "coin-images.coingecko.com"]);
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_TREND_POINTS = 28;

export type CoinMarketRow = {
  id: string;
  name: string;
  /** Provider-hosted HTTPS logo, or null when CoinGecko returned none or an untrusted host. */
  imageUrl: string | null;
  /** Current price in the requested currency, or null when unavailable. */
  currentPrice: number | null;
  /** Market capitalisation (circulating supply x price) in the requested currency, or null when unavailable. */
  marketCap: number | null;
  /** Trading volume over the last 24 hours in the requested currency, or null when unavailable. */
  totalVolume: number | null;
  /** Price change over the last 24 hours, in percent, or null when unavailable. */
  change24h: number | null;
  /** About 28 prices across the last 7 days, only when the trend was requested. */
  trend: number[] | null;
  /** Every price of CoinGecko's 7-day sparkline (about one an hour, oldest first), only when the trend was requested. */
  sparkline?: number[] | null;
};

function safeCoinImage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !IMAGE_HOSTS.has(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Evenly spaced points from a longer price series, always including the first and last. */
export function downsampleTrend(values: readonly unknown[], max = MAX_TREND_POINTS): number[] | null {
  const clean = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (clean.length < 2) return null;
  if (clean.length <= max) return [...clean];
  const points: number[] = [];
  for (let index = 0; index < max; index++) {
    points.push(clean[Math.round((index * (clean.length - 1)) / (max - 1))]);
  }
  return points;
}

/**
 * Look up many coins with ONE CoinGecko request (/coins/markets?ids=...).
 * The response carries both the current price and the logo, so callers that need
 * either avoid one heavy request per coin and stay inside the provider's rate limit.
 * Pass `withTrend` to also receive a 7-day price trend (a larger response, so it is off by default).
 */
export async function fetchCoinMarketsByIds(
  coinIds: readonly string[],
  vsCurrency = "usd",
  options: { withTrend?: boolean; caller?: string } = {},
): Promise<Map<string, CoinMarketRow>> {
  return (await fetchCoinMarketsSnapshot(coinIds, vsCurrency, options)).rows;
}

/** The same one request, with the record of the provider's answer (link without the key, time, hash of the body). */
export type CoinMarketsSnapshot = {
  rows: Map<string, CoinMarketRow>;
  sourceUrl: string;
  retrievedAt: string;
  contentHash: string;
};

export async function fetchCoinMarketsSnapshot(
  coinIds: readonly string[],
  vsCurrency = "usd",
  options: { withTrend?: boolean; caller?: string } = {},
): Promise<CoinMarketsSnapshot> {
  const ids = [...new Set(coinIds.map((id) => id.trim().toLowerCase()).filter(Boolean))];
  const result = new Map<string, CoinMarketRow>();
  if (ids.length === 0) return { rows: result, sourceUrl: "", retrievedAt: new Date().toISOString(), contentHash: "" };
  if (ids.length > 100 || ids.some((id) => !/^[a-z0-9-]{1,100}$/.test(id))) {
    throw new Error("Invalid CoinGecko coin IDs.");
  }
  if (!/^[a-z0-9-]{2,12}$/i.test(vsCurrency)) throw new Error("Invalid CoinGecko quote currency.");
  const apiKey = process.env.COINGECKO_API_KEY?.trim();
  if (!apiKey) throw new Error("COINGECKO_API_KEY is not configured on this service.");
  const plan = (process.env.COINGECKO_API_PLAN || "demo").trim().toLowerCase();
  if (plan !== "demo" && plan !== "pro") throw new Error("COINGECKO_API_PLAN must be demo or pro.");

  const url = new URL(plan === "pro"
    ? "https://pro-api.coingecko.com/api/v3/coins/markets"
    : "https://api.coingecko.com/api/v3/coins/markets");
  url.searchParams.set("vs_currency", vsCurrency.toLowerCase());
  url.searchParams.set("ids", ids.join(","));
  url.searchParams.set("per_page", String(Math.min(250, ids.length)));
  url.searchParams.set("page", "1");
  url.searchParams.set("sparkline", options.withTrend ? "true" : "false");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    countProviderCall("coingecko", options.caller ?? "markets");
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        [plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: apiKey,
      },
      signal: controller.signal,
    });
    if (response.status === 429) throw new Error("CoinGecko rate limit reached (HTTP 429).");
    if (!response.ok) throw new Error(`CoinGecko returned HTTP ${response.status}.`);
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BYTES) throw new Error("CoinGecko response exceeded the size limit.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error("CoinGecko returned an invalid JSON response.");
    }
    if (!Array.isArray(parsed)) throw new Error("CoinGecko returned an unexpected response.");
    for (const row of parsed) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (typeof record.id !== "string") continue;
      const price = typeof record.current_price === "number" && Number.isFinite(record.current_price) && record.current_price > 0
        ? record.current_price
        : null;
      const change = typeof record.price_change_percentage_24h === "number" && Number.isFinite(record.price_change_percentage_24h)
        ? record.price_change_percentage_24h
        : null;
      const sparkline = record.sparkline_in_7d as { price?: unknown } | null | undefined;
      const trend = options.withTrend && Array.isArray(sparkline?.price) ? downsampleTrend(sparkline.price) : null;
      const sparklinePrices = options.withTrend && Array.isArray(sparkline?.price)
        ? sparkline.price.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0)
        : null;
      const positive = (value: unknown): number | null =>
        typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
      result.set(record.id.toLowerCase(), {
        id: record.id.toLowerCase(),
        marketCap: positive(record.market_cap),
        totalVolume: positive(record.total_volume),
        name: typeof record.name === "string" && record.name.trim() ? record.name : record.id,
        imageUrl: safeCoinImage(record.image),
        currentPrice: price,
        change24h: change,
        trend,
        ...(options.withTrend ? { sparkline: sparklinePrices } : {}),
      });
    }
    return {
      rows: result,
      sourceUrl: url.toString(),
      retrievedAt: new Date().toISOString(),
      contentHash: createHash("sha256").update(body).digest("hex"),
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("CoinGecko request timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
