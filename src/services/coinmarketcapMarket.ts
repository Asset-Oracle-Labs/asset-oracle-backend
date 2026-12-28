import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";
import { MAX_READ_DELAY_AFTER_OBSERVATION_MS, asRecord, checkSlugs, cmcGet, parseCmcCoinQuotes } from "./coinmarketcapRwa.js";

/**
 * Crypto market markets from CoinMarketCap's free Basic plan (owner, 28 Dec 2026), under Crypto > 24 hours (daily)
 * and Crypto > 7 days (weekly):
 * - fear_greed: the CMC Crypto Fear and Greed Index (0 to 100, updated about every 15 minutes).
 * - altcoin_season: the CMC Altcoin Season Index (0 to 100).
 * - btc_dominance: Bitcoin's share of the whole crypto market, in percent.
 * - total_market_cap and stablecoin_market_cap: the whole crypto market's, and stablecoins', value in US dollars.
 * - percent_change_7d_lead: one coin's 7-day price change minus another's, in percentage points (query.cmcSlug
 *   against query.versusCmcSlug); above 0 when the first rose more.
 * - cmc_rank: a coin's place by market value (query.cmcSlug); 1 is the largest.
 * The free plan is read at the market's time: a reading is only accepted when CoinMarketCap's own time for it is
 * close to the observation time, so a stale or late figure never settles a market.
 */
export const CMC_MARKET_SOURCE = "coinmarketcap";

export const CMC_MARKET_METRICS = [
  "fear_greed", "altcoin_season", "btc_dominance", "total_market_cap", "stablecoin_market_cap", "percent_change_7d_lead", "cmc_rank",
] as const;
export type CmcMarketMetric = typeof CMC_MARKET_METRICS[number];

/** The metrics whose line is the reading when the market opens (the others have a fixed line). */
export const CMC_MARKET_LINE_METRICS: readonly CmcMarketMetric[] = ["fear_greed", "altcoin_season", "btc_dominance", "total_market_cap", "stablecoin_market_cap"];

export function isCmcMarketMetric(metric: string): metric is CmcMarketMetric {
  return (CMC_MARKET_METRICS as readonly string[]).includes(metric);
}

/** How old a reading may be at the observation time: the two indices update every 15 minutes, the rest every 5. */
export function maxAgeMs(metric: CmcMarketMetric): number {
  return metric === "fear_greed" || metric === "altcoin_season" ? 30 * 60_000 : 15 * 60_000;
}

/** Pure: is a reading timed close enough to the observation time to settle a market? Throws with a plain reason. */
export function checkReadingTime(updatedIso: string, metric: CmcMarketMetric, observationMs: number, nowMs: number): void {
  const updated = Date.parse(updatedIso);
  if (nowMs < observationMs) throw new Error("Too early to read CoinMarketCap for this market.");
  if (nowMs - observationMs > MAX_READ_DELAY_AFTER_OBSERVATION_MS) {
    throw new Error("Too late to read CoinMarketCap for this observation time; manual review needed.");
  }
  if (!Number.isFinite(updated) || observationMs - updated > maxAgeMs(metric)) {
    throw new Error("CoinMarketCap's figure is too old for the observation time; waiting for a fresh one.");
  }
}

export type CmcMarketReading = { metric: CmcMarketMetric; value: number; updated_at: string; detail?: Record<string, unknown> };

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function timeOf(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(Date.parse(value)).toISOString();
    // Some replies give Unix seconds.
    if (typeof value === "number" && Number.isFinite(value) && value > 1e9) return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  return null;
}

/** The first record of a reply's data (an object, or the newest entry of a list). */
function dataRecord(body: unknown): Record<string, unknown> | null {
  const data = asRecord(body)?.data;
  if (Array.isArray(data)) return asRecord(data[0]);
  return asRecord(data);
}

/** Pure: the Fear and Greed reading from /v3/fear-and-greed/latest. */
export function parseFearGreed(body: unknown): CmcMarketReading {
  const row = dataRecord(body);
  const value = finite(row?.value);
  const at = timeOf(row?.update_time, row?.timestamp);
  if (value === null || value < 0 || value > 100 || !at) throw new Error("CoinMarketCap returned no Fear and Greed reading.");
  return { metric: "fear_greed", value, updated_at: at, detail: { classification: typeof row?.value_classification === "string" ? row.value_classification.slice(0, 40) : null } };
}

/** Pure: the Altcoin Season reading from /v1/altcoin-season-index/latest. */
export function parseAltcoinSeason(body: unknown): CmcMarketReading {
  const row = dataRecord(body);
  const value = finite(row?.altcoin_index ?? row?.value);
  const at = timeOf(row?.snapshot_time, row?.update_time, row?.timestamp, row?.last_updated);
  if (value === null || value < 0 || value > 100 || !at) throw new Error("CoinMarketCap returned no Altcoin Season reading.");
  return { metric: "altcoin_season", value, updated_at: at };
}

/** Pure: Bitcoin's share, the whole market's value or stablecoins' value from /v1/global-metrics/quotes/latest. */
export function parseGlobalMetric(body: unknown, metric: "btc_dominance" | "total_market_cap" | "stablecoin_market_cap"): CmcMarketReading {
  const row = dataRecord(body);
  const usd = asRecord(asRecord(row?.quote)?.USD);
  const value = metric === "btc_dominance" ? finite(row?.btc_dominance) : finite(usd?.[metric]);
  const at = timeOf(usd?.last_updated, row?.last_updated);
  if (value === null || value <= 0 || (metric === "btc_dominance" && value >= 100) || !at) {
    throw new Error(`CoinMarketCap returned no ${metric.replaceAll("_", " ")} figure.`);
  }
  return { metric, value, updated_at: at };
}

/** Pure: two coins' 7-day price changes, and the first's lead in percentage points. */
export function parseSevenDayLead(body: unknown, slug: string, versusSlug: string): CmcMarketReading {
  const quotes = parseCmcCoinQuotes(body);
  const a = quotes.get(slug);
  const b = quotes.get(versusSlug);
  if (a?.percent_change_7d === null || a?.percent_change_7d === undefined || b?.percent_change_7d === null || b?.percent_change_7d === undefined) {
    throw new Error(`CoinMarketCap returned no 7-day price change for ${slug} or ${versusSlug}.`);
  }
  const lead = Number((a.percent_change_7d - b.percent_change_7d).toFixed(6));
  return {
    metric: "percent_change_7d_lead", value: lead, updated_at: [a.last_updated, b.last_updated].sort()[0],
    detail: { slug, versus_slug: versusSlug, percent_change_7d: a.percent_change_7d, versus_percent_change_7d: b.percent_change_7d },
  };
}

/** Pure: a coin's rank by market value. */
export function parseRank(body: unknown, slug: string): CmcMarketReading {
  const quote = parseCmcCoinQuotes(body).get(slug);
  if (!quote?.cmc_rank) throw new Error(`CoinMarketCap returned no rank for ${slug}.`);
  return { metric: "cmc_rank", value: quote.cmc_rank, updated_at: quote.last_updated, detail: { slug } };
}

type Query = { cmcSlug?: string; versusCmcSlug?: string };

async function read(metric: CmcMarketMetric, query: Query): Promise<{ reading: CmcMarketReading; text: string; sourceUrl: string; retrievedAt: string }> {
  if (metric === "fear_greed") {
    const fetched = await cmcGet("/v3/fear-and-greed/latest", {});
    return { ...fetched, reading: parseFearGreed(fetched.body) };
  }
  if (metric === "altcoin_season") {
    const fetched = await cmcGet("/v1/altcoin-season-index/latest", {});
    return { ...fetched, reading: parseAltcoinSeason(fetched.body) };
  }
  if (metric === "btc_dominance" || metric === "total_market_cap" || metric === "stablecoin_market_cap") {
    const fetched = await cmcGet("/v1/global-metrics/quotes/latest", {});
    return { ...fetched, reading: parseGlobalMetric(fetched.body, metric) };
  }
  if (metric === "percent_change_7d_lead") {
    const [slug, versus] = checkSlugs([String(query.cmcSlug ?? ""), String(query.versusCmcSlug ?? "")]);
    if (!versus) throw new Error("A head-to-head coin market needs two different CoinMarketCap slugs.");
    const fetched = await cmcGet("/v2/cryptocurrency/quotes/latest", { slug: `${slug},${versus}` });
    return { ...fetched, reading: parseSevenDayLead(fetched.body, slug, versus) };
  }
  const [slug] = checkSlugs([String(query.cmcSlug ?? "")]);
  const fetched = await cmcGet("/v2/cryptocurrency/quotes/latest", { slug });
  return { ...fetched, reading: parseRank(fetched.body, slug) };
}

/** The lines for new markets: one request per kind of figure, whatever the number of templates. */
export async function fetchCmcMarketSpots(metrics: readonly string[]): Promise<Map<CmcMarketMetric, number>> {
  const wanted = [...new Set(metrics.filter(isCmcMarketMetric).filter((metric) => CMC_MARKET_LINE_METRICS.includes(metric)))];
  const spots = new Map<CmcMarketMetric, number>();
  let global: unknown;
  for (const metric of wanted) {
    try {
      if (metric === "btc_dominance" || metric === "total_market_cap" || metric === "stablecoin_market_cap") {
        global ??= (await cmcGet("/v1/global-metrics/quotes/latest", {})).body;
        spots.set(metric, parseGlobalMetric(global, metric).value);
      } else {
        spots.set(metric, (await read(metric, {})).reading.value);
      }
    } catch (error) {
      console.error(`Could not read CoinMarketCap's ${metric.replaceAll("_", " ")}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return spots;
}

/** Evidence for one market: the figure, accepted only when it is timed close to the observation time. */
export async function cmcMarketEvidence(metric: string, query: Query, observationMs: number): Promise<DataSourceResult<CmcMarketReading>> {
  if (!isCmcMarketMetric(metric)) throw new Error(`CoinMarketCap market metric "${metric.slice(0, 40)}" is not supported.`);
  if (Date.now() < observationMs) throw new Error("Too early to read CoinMarketCap for this market.");
  const { reading, text, sourceUrl, retrievedAt } = await read(metric, query);
  checkReadingTime(reading.updated_at, metric, observationMs, Date.parse(retrievedAt));
  return {
    provider: CMC_MARKET_SOURCE,
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: reading,
  };
}
