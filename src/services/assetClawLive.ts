import { fetchAssetClawMinuteCandles, fetchAssetClawToken, fetchAssetClawTokenIsToken0, minuteUsdPoints } from "./assetClaw.js";

/**
 * Owner's request (14 Dec 2026): AssetClaw token cards (SHALOM, WNT…) get a live chart like the crypto cards, changing
 * every 30 seconds rather than every hour. AssetClaw has no price stream, so the server reads the token's US dollar
 * price at most once every 30 seconds per token, and only while a card asks for it. Each reading is kept for two
 * hours. The hour before the server started watching comes from the main pool's 1-minute trades (read again every
 * 10 minutes). A token that did not trade keeps its last price, so its line moves only with the dollar price of the
 * token it is paired with.
 */
export const LIVE_STEP_MS = 30_000;
const WINDOW_MS = 60 * 60_000;
const KEEP_MS = 2 * WINDOW_MS;
const SEED_EVERY_MS = 10 * 60_000;
const POOL_EVERY_MS = 6 * 60 * 60_000;

export type LiveChart = { trend: number[]; change: number | null; stepSeconds: number; updatedAt: string };
type Point = { t: number; usd: number };

/**
 * Pure: one price per 30-second step over the last hour, ending now, carrying the last known price forward. Steps
 * before the first known price take that first price. Null without any price.
 */
export function liveSeries(points: readonly Point[], nowMs: number, stepMs = LIVE_STEP_MS, windowMs = WINDOW_MS): { trend: number[]; change: number | null } | null {
  const sorted = points.filter((point) => point.t <= nowMs && point.usd > 0).sort((a, b) => a.t - b.t);
  if (sorted.length === 0) return null;
  const start = nowMs - windowMs;
  let index = 0;
  let last: number | null = null;
  while (index < sorted.length && sorted[index].t <= start) { last = sorted[index].usd; index++; }
  const firstInWindow = last ?? sorted[index].usd;
  const trend: number[] = [];
  for (let stepEnd = start + stepMs; stepEnd <= nowMs; stepEnd += stepMs) {
    while (index < sorted.length && sorted[index].t <= stepEnd) { last = sorted[index].usd; index++; }
    trend.push(last ?? firstInWindow);
  }
  if (trend.length < 2) return null;
  const change = trend[0] > 0 ? Number((((trend[trend.length - 1] - trend[0]) / trend[0]) * 100).toFixed(3)) : null;
  return { trend, change };
}

type Watch = {
  samples: Point[];
  seed: Point[];
  seededAt: number;
  polledAt: number;
  pool: { address: string; tokenIsToken0: boolean; at: number } | null;
  pending: Promise<void> | null;
};
const watches = new Map<string, Watch>();

async function poll(token: string, watch: Watch, now: number): Promise<void> {
  const { token: reading } = await fetchAssetClawToken(token);
  const priceUsd = reading.price_usd;
  if (!(priceUsd !== null && priceUsd > 0)) throw new Error(`AssetClaw has no US dollar price for token ${token}.`);
  watch.samples.push({ t: now, usd: priceUsd });
  watch.samples = watch.samples.filter((point) => now - point.t <= KEEP_MS);
  if (now - watch.seededAt < SEED_EVERY_MS || !reading.mainPool) return;
  watch.seededAt = now;
  try {
    if (!watch.pool || watch.pool.address !== reading.mainPool || now - watch.pool.at > POOL_EVERY_MS) {
      watch.pool = { address: reading.mainPool, tokenIsToken0: await fetchAssetClawTokenIsToken0(token, reading.mainPool), at: now };
    }
    const candles = await fetchAssetClawMinuteCandles(watch.pool.address, now - WINDOW_MS - 2 * 60_000);
    watch.seed = minuteUsdPoints(candles, watch.pool.tokenIsToken0, priceUsd, now);
  } catch (error) {
    console.warn(`Live chart: AssetClaw 1-minute trades for ${token} failed:`, error instanceof Error ? error.message : "Unknown error");
  }
}

/** The live chart for an allowed AssetClaw token (the caller checks). Null when AssetClaw gives no price. */
export async function getAssetClawLiveChart(token: string, now = Date.now()): Promise<LiveChart | null> {
  let watch = watches.get(token);
  if (!watch) {
    watch = { samples: [], seed: [], seededAt: 0, polledAt: 0, pool: null, pending: null };
    watches.set(token, watch);
  }
  if (!watch.pending && now - watch.polledAt >= LIVE_STEP_MS) {
    watch.polledAt = now;
    const current = watch;
    current.pending = poll(token, current, now)
      .catch((error) => { console.warn(`Live chart for ${token} failed:`, error instanceof Error ? error.message : "Unknown error"); })
      .finally(() => { current.pending = null; });
  }
  if (watch.pending) await watch.pending;
  // The seed fills the hour before the server watched; the server's own readings win from the first one on.
  const firstSample = watch.samples[0]?.t ?? Infinity;
  const points = [...watch.seed.filter((point) => point.t < firstSample), ...watch.samples];
  // One reading alone would draw a flat line nobody watched; the card keeps its day chart until a second one.
  if (points.length < 2) return null;
  const series = liveSeries(points, now);
  if (!series) return null;
  const updatedAt = watch.samples.length > 0 ? watch.samples[watch.samples.length - 1].t : now;
  return { ...series, stepSeconds: LIVE_STEP_MS / 1000, updatedAt: new Date(updatedAt).toISOString() };
}
