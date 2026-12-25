import type { DataSourceResult } from "./dataProviders.js";
import { getJsonPaced } from "./rwaDataProviders.js";

/**
 * Asset Chain network markets (owner, 25 Dec 2026): questions about the Asset Chain blockchain itself, one whole UTC
 * day at a time, like the other one-day count markets (window "day"): staking closes at 23:30 UTC the night before, the
 * day is counted once it is over, and the line is worked out from the 7 days before, never a fixed number.
 *
 * - "transactions": the day's transactions, from the Asset Chain explorer's daily chart (Blockscout,
 *   scan.assetchain.org). Line: the daily average of the 7 days before.
 * - "dex_volume_usd": the day's DEX trading volume on Asset Chain in USD, from DefiLlama's daily DEX volume for the
 *   chain. Line: the median day of the 7 days before (a few large swaps make the average far above a usual day).
 * - "tvl_usd": Asset Chain's total value locked in USD at the end of the day, from DefiLlama's daily chain value.
 *   Line: the average of the 7 days before.
 *
 * Each can be moved by a player (cheap transactions, trading with oneself, or parking money in the chain's few pools),
 * so these markets carry the "can be influenced" label and low stake caps (see influenceableMarkets.ts).
 */
export const ASSET_CHAIN_NETWORK_SOURCE = "assetchain-network";
export const ASSET_CHAIN_NETWORK_METRICS = ["transactions", "dex_volume_usd", "tvl_usd"] as const;
export type AssetChainNetworkMetric = typeof ASSET_CHAIN_NETWORK_METRICS[number];

const EXPLORER_CHART_URL = "https://scan.assetchain.org/api/v2/stats/charts/transactions";
/** DefiLlama's name for the chain. */
export const DEFILLAMA_ASSET_CHAIN = "Asset Chain";
const DEFILLAMA_DEX_URL = `https://api.llama.fi/overview/dexs/${encodeURIComponent(DEFILLAMA_ASSET_CHAIN)}?excludeTotalDataChart=false&excludeTotalDataChartBreakdown=true`;
const DEFILLAMA_TVL_URL = `https://api.llama.fi/v2/historicalChainTvl/${encodeURIComponent(DEFILLAMA_ASSET_CHAIN)}`;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
/**
 * How long after a day ends each source is read: the explorer fills its chart just after midnight. DefiLlama keeps
 * updating the newest day's figure while it runs, so its day is read a few hours later, once its own run has finished.
 */
export const EXPLORER_SETTLE_MS = 30 * 60_000;
export const DEFILLAMA_DEX_SETTLE_MS = 4 * 60 * 60_000;
export const DEFILLAMA_TVL_SETTLE_MS = 2 * 60 * 60_000;
const MAX_DAYS = 31;

export function isAssetChainNetworkMetric(metric: string): metric is AssetChainNetworkMetric {
  return (ASSET_CHAIN_NETWORK_METRICS as readonly string[]).includes(metric.trim());
}

/** Pure: every UTC day from `start` to `end`, both included. */
export function daysFrom(start: string, end: string): string[] {
  if (!DAY_PATTERN.test(start) || !DAY_PATTERN.test(end)) throw new Error("Days must be written as YYYY-MM-DD.");
  const first = Date.parse(`${start}T00:00:00Z`);
  const last = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) throw new Error("The last day must not be before the first.");
  const count = Math.round((last - first) / DAY_MS) + 1;
  if (count > MAX_DAYS) throw new Error(`At most ${MAX_DAYS} days can be read at once.`);
  return Array.from({ length: count }, (_, index) => new Date(first + index * DAY_MS).toISOString().slice(0, 10));
}

/** Pure: whether a UTC day has ended at least `settleMs` ago. */
export function dayIsOver(day: string, nowMs: number, settleMs: number): boolean {
  return nowMs >= Date.parse(`${day}T00:00:00Z`) + DAY_MS + settleMs;
}

/** Pure: transactions per UTC day from the explorer's chart (`{ chart_data: [{ date, transaction_count }] }`). */
export function explorerDailyTransactions(body: unknown): Map<string, number> {
  const list = Array.isArray(body) ? body : Array.isArray((body as { chart_data?: unknown } | null)?.chart_data)
    ? (body as { chart_data: unknown[] }).chart_data : null;
  if (!list) throw new Error("The Asset Chain explorer returned an unexpected transactions chart.");
  const byDay = new Map<string, number>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const date = String((item as { date?: unknown }).date ?? "");
    const count = Number((item as { transaction_count?: unknown; tx_count?: unknown }).transaction_count ?? (item as { tx_count?: unknown }).tx_count);
    if (DAY_PATTERN.test(date) && Number.isFinite(count) && count >= 0) byDay.set(date, count);
  }
  return byDay;
}

/**
 * Pure: DEX volume in USD per UTC day from DefiLlama's chain overview (`totalDataChart: [[unixSeconds, usd], ...]`).
 * DefiLlama leaves out days with no trades, so a day missing between two listed days counts as 0 (see pickDays).
 */
export function defiLlamaDailyVolumes(body: unknown): Map<string, number> {
  const chart = (body as { totalDataChart?: unknown } | null)?.totalDataChart;
  if (!Array.isArray(chart)) throw new Error("DefiLlama returned an unexpected DEX volume chart.");
  const byDay = new Map<string, number>();
  for (const point of chart) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const seconds = Number(point[0]);
    const value = Number(point[1]);
    if (!Number.isFinite(seconds) || !Number.isFinite(value) || value < 0) continue;
    byDay.set(new Date(seconds * 1000).toISOString().slice(0, 10), value);
  }
  return byDay;
}

/**
 * Pure: Asset Chain's value locked in USD per UTC day from DefiLlama's chain history (`[{ date: unixSeconds, tvl }]`).
 * The newest day keeps changing until it ends; a day is final once a later day is listed.
 */
export function defiLlamaDailyTvl(body: unknown): Map<string, number> {
  if (!Array.isArray(body)) throw new Error("DefiLlama returned an unexpected chain value history.");
  const byDay = new Map<string, number>();
  for (const point of body) {
    if (!point || typeof point !== "object") continue;
    const seconds = Number((point as { date?: unknown }).date);
    const value = Number((point as { tvl?: unknown }).tvl);
    if (!Number.isFinite(seconds) || !Number.isFinite(value) || value < 0) continue;
    byDay.set(new Date(seconds * 1000).toISOString().slice(0, 10), value);
  }
  return byDay;
}

/**
 * Pure: the value of each day from `start` to `end`. A day the source has not listed is 0 only when `missingIsZero`
 * and the source already lists a later day (so it has moved past it); otherwise the reading is refused.
 */
export function pickDays(byDay: Map<string, number>, start: string, end: string, sourceName: string, missingIsZero = false): Array<{ date: string; value: number }> {
  const latest = [...byDay.keys()].sort().at(-1) ?? "";
  return daysFrom(start, end).map((date) => {
    const value = byDay.get(date);
    if (value !== undefined) return { date, value };
    if (missingIsZero && latest > date) return { date, value: 0 };
    throw new Error(`${sourceName} has no figure for ${date} yet.`);
  });
}

/** Pure: the middle value (the mean of the two middle values for an even count). */
export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("No values to take the median of.");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export type AssetChainNetworkReading = {
  metric: AssetChainNetworkMetric;
  /** The total over the days, under the metric's own name, so the evidence collector reads it directly. */
  transactions?: number;
  dex_volume_usd?: number;
  tvl_usd?: number;
  start: string;
  end: string;
  days: Array<{ date: string; value: number }>;
};

async function readDays(metric: AssetChainNetworkMetric, start: string, end: string): Promise<DataSourceResult<Array<{ date: string; value: number }>>> {
  if (metric === "transactions") {
    const result = await getJsonPaced<unknown>(ASSET_CHAIN_NETWORK_SOURCE, new URL(EXPLORER_CHART_URL));
    return { ...result, data: pickDays(explorerDailyTransactions(result.data), start, end, "The Asset Chain explorer") };
  }
  if (metric === "dex_volume_usd") {
    const result = await getJsonPaced<unknown>("defillama", new URL(DEFILLAMA_DEX_URL));
    return { ...result, data: pickDays(defiLlamaDailyVolumes(result.data), start, end, "DefiLlama", true) };
  }
  const result = await getJsonPaced<unknown>("defillama", new URL(DEFILLAMA_TVL_URL));
  const byDay = defiLlamaDailyTvl(result.data);
  // The last day must be final: DefiLlama has started the next one.
  const latest = [...byDay.keys()].sort().at(-1) ?? "";
  if (latest <= end) throw new Error(`DefiLlama has not closed ${end} for Asset Chain yet; waiting for it.`);
  return { ...result, data: pickDays(byDay, start, end, "DefiLlama") };
}

/**
 * Evidence for a market: the metric over its days (one day for a market). Refused until the last day has ended and the
 * source has had time to file it, so a market is never settled on a day that is still running.
 */
export async function assetChainNetworkEvidence(metric: string, start: string, end: string, nowMs = Date.now()): Promise<DataSourceResult<AssetChainNetworkReading>> {
  const name = metric.trim();
  if (!isAssetChainNetworkMetric(name)) throw new Error("Unknown Asset Chain network metric.");
  const settle = name === "transactions" ? EXPLORER_SETTLE_MS : name === "dex_volume_usd" ? DEFILLAMA_DEX_SETTLE_MS : DEFILLAMA_TVL_SETTLE_MS;
  if (!dayIsOver(end, nowMs, settle)) throw new Error(`${end} is not over on Asset Chain yet, or not yet filed by the source; waiting for it.`);
  const result = await readDays(name, start, end);
  // Counts add up over the days; the value locked is the last day's.
  const value = name === "tvl_usd" ? result.data[result.data.length - 1].value : result.data.reduce((sum, day) => sum + day.value, 0);
  return { ...result, provider: ASSET_CHAIN_NETWORK_SOURCE, data: { metric: name, [name]: value, start, end, days: result.data } };
}

/**
 * The line of a one-day market from the 7 days before it (lineWeekBefore): the daily average of transactions or value
 * locked, or the median day of DEX volume. Unrounded; the generator rounds it like every one-day count line.
 */
export async function assetChainNetworkWeekLine(metric: string, start: string, end: string): Promise<number> {
  const name = metric.trim();
  if (!isAssetChainNetworkMetric(name)) throw new Error("Unknown Asset Chain network metric.");
  const days = (await readDays(name, start, end)).data.map((day) => day.value);
  return name === "dex_volume_usd" ? median(days) : days.reduce((sum, value) => sum + value, 0) / days.length;
}
