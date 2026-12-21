import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";
import { DATA_FEEDS } from "./dataFeedCatalog.js";

/**
 * Tokenized treasury funds from RWA Pipe (https://rwapipe.com/api). Free and public: no key is needed (100 requests a
 * minute per IP; RWAPIPE_API_KEY, if set, raises that to 1,000). One request per fund reads every chain it is on.
 *
 * Metrics, for one fund symbol across all of its chains:
 * - tvl_change_24h: the percent change of the fund's total value over the last 24 hours (RWA Pipe's own change24h,
 *   weighted by each chain's value).
 * - apy: the fund's yield. Only some funds report one (USYC, USDY); a fund without one gets no yield market.
 *
 * RWA Pipe gives no timestamps, so a reading is only accepted within MAX_READ_DELAY_MS of the observation time. A later
 * live reading is refused; the bot's own stored feed readings may stand in for it (see pickStoredBracket), else the
 * market is retried, then flagged for review.
 */
const BASE_URL = "https://rwapipe.com/api";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 5_000_000;
const SYMBOL = /^[A-Za-z0-9]{2,12}$/;

export const RWAPIPE_METRICS = ["tvl_change_24h", "apy", "total_tvl"] as const;
export type RwaPipeMetric = typeof RWAPIPE_METRICS[number];

/** No provider timestamp, so the reading itself must be taken close to the observation time. */
export const MAX_READ_DELAY_MS = 45 * 60_000;

export type RwaPipeFundReading = {
  symbol: string;
  chains: Array<{ chain: string; address: string; tvl: number; change24h: number | null; apy: number | null }>;
  total_tvl: number | null;
  tvl_change_24h: number | null;
  apy: number | null;
  /** Set when the value came from the bot's own stored feed readings instead of a live read. */
  stored_readings?: { feed_id: string; before: StoredFeedPoint; after: StoredFeedPoint };
};

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Pure: one fund's reading from a /tokens?search= reply. Only entries whose symbol matches exactly are counted, so a
 * search for "USDY" never adds "rUSDY". The 24-hour change is the change of the summed value: each chain's value 24 hours
 * ago is its value divided by (1 + change24h / 100). Chains without a change figure are left out of that sum.
 */
export function parseRwaPipeFund(body: unknown, symbol: string): RwaPipeFundReading {
  const wanted = symbol.toUpperCase();
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : null;
  const rows = Array.isArray(data) ? data : [];
  const chains: RwaPipeFundReading["chains"] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.symbol !== "string" || row.symbol.toUpperCase() !== wanted) continue;
    const tvl = finite(row.tvl);
    if (tvl === null || tvl < 0) continue;
    chains.push({
      chain: typeof row.chain === "string" ? row.chain : "",
      address: typeof row.address === "string" ? row.address : "",
      tvl,
      change24h: finite(row.change24h),
      apy: finite(row.apy),
    });
  }
  const total = chains.reduce((sum, chain) => sum + chain.tvl, 0);
  const withChange = chains.filter((chain) => chain.change24h !== null && chain.change24h > -100 && chain.tvl > 0);
  const now = withChange.reduce((sum, chain) => sum + chain.tvl, 0);
  const before = withChange.reduce((sum, chain) => sum + chain.tvl / (1 + chain.change24h! / 100), 0);
  // The yield of the largest chain that reports one: the same fund pays the same rate on every chain.
  const apy = [...chains].filter((chain) => chain.apy !== null && chain.apy > 0 && chain.apy < 50)
    .sort((a, b) => b.tvl - a.tvl)[0]?.apy ?? null;
  return {
    symbol: wanted,
    chains,
    total_tvl: chains.length > 0 && total > 0 ? total : null,
    tvl_change_24h: before > 0 ? Number((((now - before) / before) * 100).toFixed(4)) : null,
    apy,
  };
}

/** Pure: refuse a reading taken too long after the observation time (RWA Pipe has no timestamps of its own). */
export function checkReadDelay(observationMs: number, readMs: number): void {
  if (readMs - observationMs > MAX_READ_DELAY_MS) {
    throw new Error("Too late to read RWA Pipe for this observation time (it has no history or timestamps); manual review needed.");
  }
}

async function fetchFund(symbol: string): Promise<{ body: unknown; text: string; sourceUrl: string; retrievedAt: string }> {
  if (!SYMBOL.test(symbol)) throw new Error("Invalid RWA Pipe fund symbol.");
  const url = new URL(`${BASE_URL}/tokens`);
  url.searchParams.set("search", symbol.toUpperCase());
  url.searchParams.set("limit", "100");
  const key = process.env.RWAPIPE_API_KEY?.trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", ...(key ? { "x-api-key": key } : {}) },
      signal: controller.signal,
    });
    if (response.status === 429) throw new Error("RWA Pipe rate limit reached (HTTP 429).");
    if (!response.ok) throw new Error(`RWA Pipe returned HTTP ${response.status}.`);
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("RWA Pipe response exceeded the size limit.");
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error("RWA Pipe returned an invalid JSON response."); }
    if (!body || typeof body !== "object" || (body as { success?: unknown }).success === false) {
      throw new Error("RWA Pipe did not return a successful result.");
    }
    return { body, text, sourceUrl: url.toString(), retrievedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error(`RWA Pipe request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Current readings for several funds (one request each), used to set price-relative targets. */
export async function fetchRwaPipeFunds(symbols: readonly string[]): Promise<Map<string, RwaPipeFundReading>> {
  const readings = new Map<string, RwaPipeFundReading>();
  for (const symbol of [...new Set(symbols.map((value) => value.toUpperCase()))]) {
    try {
      const { body } = await fetchFund(symbol);
      readings.set(symbol, parseRwaPipeFund(body, symbol));
    } catch (error) {
      console.error(`Could not read RWA Pipe fund ${symbol}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return readings;
}

/** Evidence for one market, accepted only if read close enough to the observation time. */
export async function rwaPipeFundEvidence(symbol: string, observationMs: number): Promise<DataSourceResult<RwaPipeFundReading>> {
  const { body, text, sourceUrl, retrievedAt } = await fetchFund(symbol);
  checkReadDelay(observationMs, Date.parse(retrievedAt));
  return {
    provider: "rwapipe",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: parseRwaPipeFund(body, symbol),
  };
}

/**
 * When the bot misses the live window (for example while its service was asleep, 20 Dec 2026), its own Asset Oracle
 * Data feed readings of the same fund and metric can stand in: one taken at or before the observation time and one
 * after it, each within STORED_BRACKET_MAX_MS of it, with the same value. The value cannot have changed in between
 * without RWA Pipe showing a different figure on the later reading, so the observation-time value is known.
 * Readings that differ, or a missing side, leave the market for manual review as before.
 */
export const STORED_BRACKET_MAX_MS = 12 * 3_600_000;

export type StoredFeedPoint = { value: number; observed_at: string; retrieved_at: string; source_url: string; content_hash: string };

/** Pure: the two stored readings that pin the value at the observation time, or null when they do not. */
export function pickStoredBracket(
  points: ReadonlyArray<StoredFeedPoint>,
  observationMs: number,
  maxGapMs = STORED_BRACKET_MAX_MS,
): { before: StoredFeedPoint; after: StoredFeedPoint } | null {
  let before: StoredFeedPoint | null = null;
  let after: StoredFeedPoint | null = null;
  for (const point of points) {
    const at = Date.parse(point.observed_at);
    if (!Number.isFinite(at) || !Number.isFinite(point.value)) continue;
    if (at <= observationMs) {
      if (observationMs - at <= maxGapMs && (!before || at > Date.parse(before.observed_at))) before = point;
    } else if (at - observationMs <= maxGapMs && (!after || at < Date.parse(after.observed_at))) {
      after = point;
    }
  }
  if (!before || !after || before.value !== after.value) return null;
  return { before, after };
}

/** The stored feed for one fund and metric, if Asset Oracle Data reads it on this network. */
export function storedFeedFor(symbol: string, metric: string): string | null {
  const wanted = symbol.toUpperCase();
  const feed = DATA_FEEDS.find((item) => item.sourceId === "rwapipe" && item.metric === metric
    && String(item.query.fundSymbol ?? "").toUpperCase() === wanted);
  return feed?.id ?? null;
}
