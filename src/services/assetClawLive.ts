import { fetchAssetClawToken, fetchAssetClawUsdCandles } from "./assetClaw.js";
import { assetClawStreamHealthy, followAssetClawStream, type StreamPrice } from "./assetClawStream.js";

/**
 * Owner's request (14 Dec 2026): AssetClaw token cards (SHALOM, WNT…) get a live chart like the crypto cards, changing
 * every 30 seconds rather than every hour. Prices come from AssetClaw's live price stream (assetClawStream.ts), which
 * pushes each change; when the stream is down or refused, the server reads the token's US dollar price at most once
 * every 30 seconds per token, and only while a card asks for it. Each price is kept for two hours. The hour before the
 * server started watching comes from AssetClaw's 30-second US dollar candles for the token (read again every 10
 * minutes). A token that did not trade keeps its last price, so its line moves only with the dollar price of the token
 * it is paired with.
 */
export const LIVE_STEP_MS = 30_000;
const WINDOW_MS = 60 * 60_000;
const KEEP_MS = 2 * WINDOW_MS;
const SEED_EVERY_MS = 10 * 60_000;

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
  pending: Promise<void> | null;
};
const watches = new Map<string, Watch>();

function watchOf(token: string): Watch {
  let watch = watches.get(token);
  if (!watch) {
    watch = { samples: [], seed: [], seededAt: 0, polledAt: 0, pending: null };
    watches.set(token, watch);
  }
  return watch;
}

function addSample(watch: Watch, point: Point, now: number): void {
  const last = watch.samples[watch.samples.length - 1];
  if (last && last.usd === point.usd && last.t >= point.t) return;
  watch.samples.push(point);
  watch.samples.sort((a, b) => a.t - b.t);
  watch.samples = watch.samples.filter((sample) => now - sample.t <= KEEP_MS);
}

/** Prices pushed by AssetClaw's stream. */
export function recordStreamPrices(prices: readonly StreamPrice[], now = Date.now()): void {
  for (const price of prices) addSample(watchOf(price.token), { t: price.t, usd: price.priceUsd }, now);
}

/** Follow these tokens on AssetClaw's live price stream (the tokens our own AssetClaw markets use). */
export function followAssetClawPrices(tokens: readonly string[]): void {
  followAssetClawStream(tokens, (prices) => recordStreamPrices(prices));
}

async function refresh(token: string, watch: Watch, now: number, askPrice: boolean): Promise<void> {
  if (askPrice) {
    const { token: reading } = await fetchAssetClawToken(token);
    const priceUsd = reading.price_usd;
    if (!(priceUsd !== null && priceUsd > 0)) throw new Error(`AssetClaw has no US dollar price for token ${token}.`);
    addSample(watch, { t: now, usd: priceUsd }, now);
  }
  if (now - watch.seededAt < SEED_EVERY_MS) return;
  watch.seededAt = now;
  try {
    const candles = await fetchAssetClawUsdCandles(token, "30s", now - WINDOW_MS - 60_000, 200);
    watch.seed = candles.map((candle) => ({ t: Math.min(candle.t + 30_000, now), usd: candle.c })).filter((point) => point.usd > 0);
  } catch (error) {
    console.warn(`Live chart: AssetClaw 30-second candles for ${token} failed:`, error instanceof Error ? error.message : "Unknown error");
  }
}

/** The live chart for an allowed AssetClaw token (the caller checks). Null when AssetClaw gives no price. */
export async function getAssetClawLiveChart(token: string, now = Date.now()): Promise<LiveChart | null> {
  const watch = watchOf(token);
  // With the stream open, a token it has priced needs no asking: its last price still holds (checked every 5 seconds).
  const streamed = assetClawStreamHealthy(now) && watch.samples.length > 0;
  const askPrice = !streamed && now - watch.polledAt >= LIVE_STEP_MS;
  if (!watch.pending && (askPrice || now - watch.seededAt >= SEED_EVERY_MS)) {
    if (askPrice) watch.polledAt = now;
    const current = watch;
    current.pending = refresh(token, current, now, askPrice)
      .catch((error) => { console.warn(`Live chart for ${token} failed:`, error instanceof Error ? error.message : "Unknown error"); })
      .finally(() => { current.pending = null; });
  }
  if (watch.pending) await watch.pending;
  // The seed fills the hour before the server watched; the server's own prices win from the first one on.
  const firstSample = watch.samples[0]?.t ?? Infinity;
  const points = [...watch.seed.filter((point) => point.t < firstSample), ...watch.samples];
  const latest = watch.samples[watch.samples.length - 1];
  if (streamed && latest) points.push({ t: now, usd: latest.usd });
  // One reading alone would draw a flat line nobody watched; the card keeps its day chart until a second one.
  if (points.length < 2) return null;
  const series = liveSeries(points, now);
  if (!series) return null;
  return { ...series, stepSeconds: LIVE_STEP_MS / 1000, updatedAt: new Date(streamed ? now : latest?.t ?? now).toISOString() };
}
