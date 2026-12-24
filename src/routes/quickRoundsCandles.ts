import { Router } from "express";
import { getJson, QUICK_ASSETS, usesOtherExchanges, type QuickAsset } from "../services/quickRoundsPrice.js";

/**
 * Quick Rounds chart prices for coins that Coinbase and Binance don't list (owner, 24 Dec 2026: Pi Network). The site
 * reads Coinbase and Binance straight from the browser, but the exchanges that list Pi (OKX, Bitget, Kraken) can't all
 * be read from a browser, so the site asks here instead. Only public market data is read; no key is used.
 *
 * GET /api/quick-rounds/candles?asset=PI&step=60|300 → the last 60 candles, oldest first.
 * GET /api/quick-rounds/candles?asset=PI&at=<minute in Unix seconds> → that one 1-minute candle.
 * Both answer in Binance's kline shape, [[openTime ms, open, high, low, close], ...], so the site reads them like Binance's.
 */
export type Kline = [number, string, string, string, string];
const CHART_CANDLES = 60;
const LIVE_CACHE_MS = 4_000;
const PAST_CACHE_LIMIT = 2_000;

/** Pure: OKX rows [ts, o, h, l, c, ...] (newest first) as klines, oldest first. */
export function okxKlines(body: unknown): Kline[] {
  const record = body as { code?: unknown; data?: unknown } | null;
  if (!record || String(record.code) !== "0" || !Array.isArray(record.data)) throw new Error("OKX returned an unexpected response.");
  return toKlines(record.data, (row) => [Number(row[0]), row[1], row[2], row[3], row[4]]);
}

/** Pure: Bitget rows [ts, o, h, l, c, ...] as klines, oldest first. */
export function bitgetKlines(body: unknown): Kline[] {
  const record = body as { code?: unknown; data?: unknown } | null;
  if (!record || String(record.code) !== "00000" || !Array.isArray(record.data)) throw new Error("Bitget returned an unexpected response.");
  return toKlines(record.data, (row) => [Number(row[0]), row[1], row[2], row[3], row[4]]);
}

/** Pure: Kraken OHLC rows [time s, o, h, l, c, ...] as klines, oldest first. */
export function krakenKlines(body: unknown): Kline[] {
  const record = body as { error?: unknown[]; result?: Record<string, unknown> } | null;
  if (!record || (Array.isArray(record.error) && record.error.length > 0) || !record.result) throw new Error("Kraken returned an unexpected response.");
  const rows = Object.entries(record.result).find(([key, value]) => key !== "last" && Array.isArray(value))?.[1];
  return toKlines(Array.isArray(rows) ? rows : [], (row) => [Number(row[0]) * 1000, row[1], row[2], row[3], row[4]]);
}

function toKlines(rows: unknown[], pick: (row: unknown[]) => unknown[]): Kline[] {
  const out: Kline[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const [time, ...prices] = pick(row);
    const text = prices.map((value) => String(value));
    if (!Number.isFinite(time) || text.some((value) => !/^\d+(\.\d+)?$/.test(value))) continue;
    out.push([Number(time), text[0]!, text[1]!, text[2]!, text[3]!]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** Pure: the exchanges to ask for the chart, in order, with their URLs. */
export function chartUrls(asset: QuickAsset, step: 60 | 300, nowSeconds: number): Array<[string, string, (body: unknown) => Kline[]]> {
  const pairs = QUICK_ASSETS[asset];
  const list: Array<[string, string, (body: unknown) => Kline[]] | null> = [
    pairs.okx ? ["OKX", `https://www.okx.com/api/v5/market/candles?instId=${pairs.okx}&bar=${step === 300 ? "5m" : "1m"}&limit=${CHART_CANDLES + 1}`, okxKlines] : null,
    pairs.bitget ? ["Bitget", `https://api.bitget.com/api/v2/spot/market/candles?symbol=${pairs.bitget}&granularity=${step === 300 ? "5min" : "1min"}&limit=${CHART_CANDLES + 1}`, bitgetKlines] : null,
    pairs.kraken ? ["Kraken", `https://api.kraken.com/0/public/OHLC?pair=${pairs.kraken}&interval=${step / 60}&since=${nowSeconds - (CHART_CANDLES + 2) * step}`, krakenKlines] : null,
  ];
  return list.filter((item): item is [string, string, (body: unknown) => Kline[]] => item !== null);
}

/** Pure: the exchanges to ask for the 1-minute candle that opens at `minute`. */
export function candleAtUrls(asset: QuickAsset, minute: number): Array<[string, string, (body: unknown) => Kline[]]> {
  const pairs = QUICK_ASSETS[asset];
  const list: Array<[string, string, (body: unknown) => Kline[]] | null> = [
    pairs.okx ? ["OKX", `https://www.okx.com/api/v5/market/history-candles?instId=${pairs.okx}&bar=1m&after=${(minute + 60) * 1000}&limit=3`, okxKlines] : null,
    pairs.bitget ? ["Bitget", `https://api.bitget.com/api/v2/spot/market/candles?symbol=${pairs.bitget}&granularity=1min&endTime=${(minute + 60) * 1000}&limit=5`, bitgetKlines] : null,
    pairs.kraken ? ["Kraken", `https://api.kraken.com/0/public/OHLC?pair=${pairs.kraken}&interval=1&since=${minute - 120}`, krakenKlines] : null,
  ];
  return list.filter((item): item is [string, string, (body: unknown) => Kline[]] => item !== null);
}

/** Pure: the asset named in the query, if it is one this route serves. */
export function servedAsset(value: unknown): QuickAsset | null {
  const asset = String(value ?? "").trim().toUpperCase();
  return asset in QUICK_ASSETS && usesOtherExchanges(asset as QuickAsset) ? (asset as QuickAsset) : null;
}

type Fetch = (url: string) => Promise<unknown>;

export function createQuickRoundsCandlesRouter(fetchJson: Fetch = getJson, now: () => number = () => Date.now()): Router {
  const router = Router();
  const live = new Map<string, { at: number; body: { source: string; klines: Kline[] } }>();
  const past = new Map<string, { source: string; klines: Kline[] }>();

  const firstThatAnswers = async (urls: Array<[string, string, (body: unknown) => Kline[]]>, keep: (klines: Kline[]) => Kline[]) => {
    for (const [name, url, parse] of urls) {
      try {
        const klines = keep(parse(await fetchJson(url)));
        if (klines.length > 0) return { source: name, klines };
      } catch { /* try the next exchange */ }
    }
    return null;
  };

  router.get("/", async (req, res) => {
    const asset = servedAsset(req.query.asset);
    if (!asset) return res.status(400).json({ error: "Only Quick Rounds coins that Coinbase and Binance don't list are served here." });
    res.set("Cache-Control", "no-store");
    if (req.query.at !== undefined) {
      const minute = Number(req.query.at);
      const nowSeconds = Math.floor(now() / 1000);
      if (!Number.isInteger(minute) || minute % 60 !== 0 || minute > nowSeconds || minute < nowSeconds - 7 * 86_400) {
        return res.status(400).json({ error: "at must be the start of a minute (Unix seconds) within the last 7 days." });
      }
      const key = `${asset}:${minute}`;
      const known = past.get(key);
      if (known) return res.json(known.klines);
      const found = await firstThatAnswers(candleAtUrls(asset, minute), (klines) => klines.filter((row) => row[0] === minute * 1000));
      if (!found) return res.status(502).json({ error: "No exchange has that minute's price right now." });
      // A finished minute never changes, so it is kept (a few thousand at most).
      if (minute + 60 <= nowSeconds) {
        if (past.size >= PAST_CACHE_LIMIT) past.delete(past.keys().next().value!);
        past.set(key, found);
      }
      res.set("X-Price-Source", found.source);
      return res.json(found.klines);
    }
    const step = Number(req.query.step ?? 60) === 300 ? 300 : 60;
    const key = `${asset}:${step}`;
    const cached = live.get(key);
    if (cached && now() - cached.at < LIVE_CACHE_MS) {
      res.set("X-Price-Source", cached.body.source);
      return res.json(cached.body.klines);
    }
    const found = await firstThatAnswers(chartUrls(asset, step, Math.floor(now() / 1000)), (klines) => klines.slice(-CHART_CANDLES));
    if (!found) return res.status(502).json({ error: "No exchange has this coin's prices right now." });
    live.set(key, { at: now(), body: found });
    res.set("X-Price-Source", found.source);
    return res.json(found.klines);
  });
  return router;
}
