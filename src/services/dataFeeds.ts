/**
 * Asset Oracle Data: refresh timing and the signed-off record of each reading. Pure, so it can be tested.
 *
 * Each reading is stored with a fingerprint: the keccak-256 hash of a fixed text (the "payload") holding the feed,
 * the provider, the source link, the times, the value and the hash of the provider's raw answer. Anyone can rebuild
 * the payload from the API response and check the fingerprint.
 */
import { keccak256, toBytes } from "viem";
import type { DataFeed } from "./dataFeedCatalog.js";

export const DATA_FORMAT = "asset-oracle-data-v1";

/**
 * How often each provider's feeds are read, in minutes. The free provider plans are limited and Markets uses the
 * same keys, so the defaults are gentle. DATA_FEED_REFRESH_MINUTES_<SOURCE> (for example
 * DATA_FEED_REFRESH_MINUTES_COINGECKO=60) changes them once a paid plan is in place.
 */
export const DEFAULT_REFRESH_MINUTES: Readonly<Record<string, number>> = {
  coingecko: 360,
  exchangerate: 720,
  defillama: 60,
  "coinmarketcap-rwa": 360,
  rwapipe: 360,
  // AssetClaw Markets (partner): Asset Chain token figures, one request per token (the free key allows 2,000 a day).
  assetclaw: 60,
  // BLS's free API allows 25 requests a day per address, shared with Markets: once a day.
  bls: 1440,
  // Sports results (one request per run for football, two for NBA). API-Sports' free NBA plan allows 100 a day.
  "football-data": 120,
  "api-nba": 180,
  // NFL results: two requests a run, every 6 hours (8 a day of the 100-a-day free American Football plan).
  "api-american-football": 360,
  // Economics: FRED series change at most once a day, but a release lands at a set hour (8:30am Eastern for most), so
  // they are checked hourly to carry it within the hour, as the markets do (120 requests a minute allowed; a reading
  // that is unchanged adds nothing). World Bank and IMF figures change a few times a year: once a day is plenty.
  fred: 60,
  "world-bank": 1440,
  imf: 1440,
  // Nigerian Exchange index closes (free plan: 3,000 calls a month, shared with Markets): once a day after the close.
  ngnmarket: 1440,
};
const FALLBACK_REFRESH_MINUTES = 360;
/** After a failed reading, the feed waits this long before it is tried again. */
export const RETRY_MINUTES = 30;
/**
 * BLS without a key allows about 25 requests a day per address, shared with Markets: retrying its five feeds every 30
 * minutes would use the whole allowance by itself and keep it used up. Without BLS_API_KEY a failed BLS feed waits 6
 * hours; with the key (500 a day) it retries like any other feed.
 */
export const BLS_RETRY_MINUTES_WITHOUT_KEY = 360;
/** A failed (or not yet filed) NGX close waits 3 hours, so a holiday or a missing key never eats the monthly calls. */
export const NGX_RETRY_MINUTES = 180;

export function retryMinutesFor(sourceId: string, env: NodeJS.ProcessEnv = process.env): number {
  if (sourceId === "bls" && !env.BLS_API_KEY?.trim()) return BLS_RETRY_MINUTES_WITHOUT_KEY;
  if (sourceId === "ngnmarket") return NGX_RETRY_MINUTES;
  return RETRY_MINUTES;
}

export function refreshMinutesFor(sourceId: string, env: NodeJS.ProcessEnv = process.env): number {
  const key = `DATA_FEED_REFRESH_MINUTES_${sourceId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const configured = Number(env[key]);
  const fallback = DEFAULT_REFRESH_MINUTES[sourceId] ?? FALLBACK_REFRESH_MINUTES;
  return Math.max(5, Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : fallback);
}

export type FeedState = { lastValueAt: number | null; lastAttemptAt: number | null; lastAttemptFailed: boolean };

/**
 * True when a feed should be read now: never read, its refresh time has passed, or a failed try may be retried. A
 * successful read counts even when it stored nothing new (a monthly figure read again before the next month's is out),
 * so an unchanged feed waits its refresh time instead of being read on every run.
 */
export function feedDue(feed: Pick<DataFeed, "sourceId">, state: FeedState | undefined, now: number, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!state || state.lastAttemptAt === null) return true;
  if (state.lastAttemptFailed) return now - state.lastAttemptAt >= retryMinutesFor(feed.sourceId, env) * 60_000;
  const since = Math.max(state.lastValueAt ?? 0, state.lastAttemptAt);
  return now - since >= refreshMinutesFor(feed.sourceId, env) * 60_000;
}

/**
 * Pure: a CoinGecko feed's figure from a /coins/markets row (current price, market cap or 24-hour volume in US
 * dollars), or null when the row lacks it or the feed reads something else.
 */
export function coinFeedValue(
  metric: string,
  row: { currentPrice: number | null; marketCap: number | null; totalVolume: number | null },
): number | null {
  if (metric === "market_data.current_price.usd") return row.currentPrice;
  if (metric === "market_data.market_cap.usd") return row.marketCap;
  if (metric === "market_data.total_volume.usd") return row.totalVolume;
  return null;
}

/** A provider value as a finite number, or null. */
export function feedNumber(value: unknown): number | null {
  const candidate = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value)
    : typeof value === "object" && value !== null && "value" in value ? Number((value as { value: unknown }).value)
    : NaN;
  return Number.isFinite(candidate) ? candidate : null;
}

export type DataReading = {
  feedId: string;
  value: number;
  unit: string;
  provider: string;
  sourceUrl: string;
  /** When the provider's value applies (for prices, the time of the provider's data point when it gives one). */
  observedAt: string;
  /** When Asset Oracle read it. */
  retrievedAt: string;
  /** SHA-256 of the provider's raw answer, as stored with market evidence. */
  contentHash: string;
};

/** The exact text a reading's fingerprint is the hash of. Keys are fixed and in a fixed order. */
export function dataPayload(reading: DataReading): string {
  return JSON.stringify({
    format: DATA_FORMAT,
    feed: reading.feedId,
    value: reading.value,
    unit: reading.unit,
    provider: reading.provider,
    sourceUrl: reading.sourceUrl,
    observedAt: new Date(reading.observedAt).toISOString(),
    retrievedAt: new Date(reading.retrievedAt).toISOString(),
    contentHash: reading.contentHash.toLowerCase(),
  });
}

export function dataFingerprint(reading: DataReading): `0x${string}` {
  return keccak256(toBytes(dataPayload(reading)));
}

/** History requests: at most this many points per call. */
export const MAX_HISTORY_POINTS = 1000;

export function parseHistoryRange(query: { from?: unknown; to?: unknown; limit?: unknown }, now: number):
  { ok: true; from: Date; to: Date; limit: number } | { ok: false; error: string } {
  const to = query.to === undefined ? new Date(now) : new Date(String(query.to));
  const from = query.from === undefined ? new Date(to.getTime() - 7 * 24 * 3_600_000) : new Date(String(query.from));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return { ok: false, error: "from and to must be ISO 8601 dates." };
  if (from > to) return { ok: false, error: "from must be before to." };
  const limitRaw = query.limit === undefined ? 500 : Number(query.limit);
  if (!Number.isInteger(limitRaw) || limitRaw < 1) return { ok: false, error: `limit must be a whole number from 1 to ${MAX_HISTORY_POINTS}.` };
  return { ok: true, from, to, limit: Math.min(MAX_HISTORY_POINTS, limitRaw) };
}

export type FeedQuality = {
  /** ok: fresh, normal market. caution: fresh but see flags. stale: not refreshed on time. no_data: never read yet. */
  level: "ok" | "caution" | "stale" | "no_data";
  flags: Array<"stale" | "thin_market" | "single_source" | "no_data">;
  /** Minutes since the provider was last checked for this feed (its latest value may be older: a monthly figure). */
  ageMinutes: number | null;
  /** How often this feed is meant to be read. */
  refreshMinutes: number;
  /** How many independent providers the value comes from. */
  sources: number;
  notes: string[];
};

/**
 * Pure: how far to trust a feed's latest value right now. Stale means the provider has not been checked for more than
 * twice its refresh interval plus half an hour (a failed provider, a paused bot). checkedAt is the last successful
 * check, which can be later than the stored value's retrievedAt when the provider still gave the same figure. Every feed currently has one provider, so
 * "single_source" is always set; it is there so apps can require several sources once feeds have them.
 */
export function feedQuality(
  feed: { sourceId: string; group: string },
  latest: { retrievedAt: string; checkedAt?: string | null } | undefined,
  now: number,
  options: { thinMarket: boolean; env?: NodeJS.ProcessEnv },
): FeedQuality {
  const refreshMinutes = refreshMinutesFor(feed.sourceId, options.env);
  const flags: FeedQuality["flags"] = [];
  const notes: string[] = [];
  if (!latest) {
    return { level: "no_data", flags: ["no_data"], ageMinutes: null, refreshMinutes, sources: 1, notes: ["No reading has been recorded for this feed yet."] };
  }
  const checkedMs = Math.max(Date.parse(latest.retrievedAt), latest.checkedAt ? Date.parse(latest.checkedAt) || 0 : 0);
  const ageMinutes = Math.max(0, Math.round((now - checkedMs) / 60_000));
  const stale = ageMinutes > refreshMinutes * 2 + 30;
  if (stale) {
    flags.push("stale");
    notes.push(`Last checked ${ageMinutes} minutes ago; it is meant to be checked every ${refreshMinutes} minutes.`);
  }
  if (options.thinMarket) {
    flags.push("thin_market");
    notes.push("Priced from a small market: one trade can move it a lot.");
  }
  flags.push("single_source");
  return { level: stale ? "stale" : options.thinMarket ? "caution" : "ok", flags, ageMinutes, refreshMinutes, sources: 1, notes };
}
