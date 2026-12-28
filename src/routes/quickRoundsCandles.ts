import { Router } from "express";
import { NETWORK } from "../config/network.js";
import { getJson, QUICK_ASSETS, toPrice8, TWO_SOURCE_MAX_GAP_BPS, usesOtherExchanges, type QuickAsset } from "../services/quickRoundsPrice.js";

/**
 * Quick Rounds chart prices for coins that Coinbase and Binance don't list (owner, 24 Dec 2026: Pi Network). The site
 * reads Coinbase and Binance straight from the browser, but the exchanges that list Pi (OKX, Bitget, Kraken) can't all
 * be read from a browser, so the site asks here instead. Only public market data is read; no key is used.
 *
 * GET /api/quick-rounds/candles?asset=PI&step=60|300 → the last 60 candles, oldest first.
 * GET /api/quick-rounds/candles?asset=PI&at=<minute in Unix seconds> → that one 1-minute candle.
 * Both answer in Binance's kline shape, [[openTime ms, open, high, low, close], ...], so the site reads them like Binance's.
 *
 * GET /api/quick-rounds/candles/settle?asset=BTC&step=60|300 → the last 60 candles of the price that settles the rounds,
 * for every Quick Rounds coin (owner, 28 Dec 2026: "some of the charts are not correct and don't tally with the result").
 * The chart used to draw one exchange, but mainnet settles on the middle of Coinbase, Binance and Kraken (Pi: Kraken,
 * OKX and Bitget), so the two could disagree. Here each minute is worked out by the same rule as the bot's 1-minute
 * candle reading: three exchanges, the middle; two, their average if they agree within 0.5%; fewer, no price. Testnet's
 * rounds settle on Coinbase (Binance when Coinbase has no candle for that minute), so testnet's chart does the same.
 * The close of the minute that ends at a round's end is then the round's closing price.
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

/** Coinbase candles [time s, low, high, open, close, volume] (newest first) as klines, oldest first. */
export function coinbaseKlines(body: unknown): Kline[] {
  if (!Array.isArray(body)) throw new Error("Coinbase returned an unexpected response.");
  return toKlines(body, (row) => [Number(row[0]) * 1000, row[3], row[2], row[1], row[4]]);
}

/** Binance klines [openTime ms, open, high, low, close, ...] as klines, oldest first. */
export function binanceKlines(body: unknown): Kline[] {
  if (!Array.isArray(body)) throw new Error("Binance returned an unexpected response.");
  return toKlines(body, (row) => [Number(row[0]), row[1], row[2], row[3], row[4]]);
}

/** One-minute candles read for the settlement chart: five hours, enough for 60 five-minute candles. */
const SETTLE_MINUTES = 300;
/** The settlement chart is read again at most this often per coin, however many people watch it. */
const SETTLE_CACHE_MS = 2_000;

type Source = [string, string, (body: unknown) => Kline[]];

/** Pure: each exchange the coin settles on, with the URL of its last five hours of 1-minute candles. */
export function settleUrls(asset: QuickAsset, nowSeconds: number, mainnet: boolean): { rule: "middle" | "coinbase-first"; sources: Source[] } {
  const pairs = QUICK_ASSETS[asset];
  const all: Array<Source | null> = [
    pairs.coinbase ? ["Coinbase", `https://api.exchange.coinbase.com/products/${pairs.coinbase}/candles?granularity=60`, coinbaseKlines] : null,
    pairs.binance ? ["Binance", `https://data-api.binance.vision/api/v3/klines?symbol=${pairs.binance}&interval=1m&limit=${SETTLE_MINUTES}`, binanceKlines] : null,
    pairs.kraken && (mainnet || usesOtherExchanges(asset)) ? ["Kraken", `https://api.kraken.com/0/public/OHLC?pair=${pairs.kraken}&interval=1&since=${nowSeconds - (SETTLE_MINUTES + 1) * 60}`, krakenKlines] : null,
    pairs.okx ? ["OKX", `https://www.okx.com/api/v5/market/candles?instId=${pairs.okx}&bar=1m&limit=${SETTLE_MINUTES}`, okxKlines] : null,
    pairs.bitget ? ["Bitget", `https://api.bitget.com/api/v2/spot/market/candles?symbol=${pairs.bitget}&granularity=1min&limit=${SETTLE_MINUTES}`, bitgetKlines] : null,
  ];
  const sources = all.filter((item): item is Source => item !== null);
  return { rule: mainnet || usesOtherExchanges(asset) ? "middle" : "coinbase-first", sources };
}

const price8 = (value: bigint) => `${value / 100_000_000n}.${String(value % 100_000_000n).padStart(8, "0")}`;
const middleOf = (values: bigint[]): bigint | null => {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length >= 3) return sorted[Math.floor(sorted.length / 2)]!;
  if (sorted.length === 2) return (sorted[0]! + sorted[1]!) / 2n;
  return null;
};

/**
 * Pure: one candle per minute by the bot's rule for each exchange's close at that minute. Three or more readings: the
 * middle of each of open, high, low and close (the middle high is never below the middle close, and so on). Two: their
 * average, only when the closes agree within 0.5%. Fewer: the minute is left out, as the bot would record no price.
 */
export function middleKlines(perExchange: readonly Kline[][]): Kline[] {
  const byMinute = new Map<number, Kline[]>();
  for (const klines of perExchange) for (const row of klines) byMinute.set(row[0], [...(byMinute.get(row[0]) ?? []), row]);
  const out: Kline[] = [];
  for (const [time, rows] of [...byMinute.entries()].sort((a, b) => a[0] - b[0])) {
    if (rows.length < 2) continue;
    const fields = [1, 2, 3, 4].map((index) => rows.map((row) => toPrice8(row[index] as string)));
    if (rows.length === 2) {
      const [a, b] = fields[3]! as [bigint, bigint];
      const low = a < b ? a : b;
      if ((a > b ? a - b : b - a) * 10_000n > low * TWO_SOURCE_MAX_GAP_BPS) continue;
    }
    const [open, high, low, close] = fields.map((values) => middleOf(values)!) as [bigint, bigint, bigint, bigint];
    out.push([time, price8(open), price8(high), price8(low), price8(close)]);
  }
  return out;
}

/** Pure: testnet's rule, minute by minute: Coinbase's candle, or Binance's where Coinbase has none. */
export function coinbaseFirstKlines(coinbase: readonly Kline[], binance: readonly Kline[]): Kline[] {
  const byMinute = new Map<number, Kline>();
  for (const row of binance) byMinute.set(row[0], row);
  for (const row of coinbase) byMinute.set(row[0], row);
  return [...byMinute.values()].sort((a, b) => a[0] - b[0]);
}

/** Pure: 1-minute klines (oldest first) as `step`-second klines: first open, highest high, lowest low, last close. */
export function groupKlines(minutes: readonly Kline[], step: 60 | 300): Kline[] {
  if (step === 60) return [...minutes];
  const out: Kline[] = [];
  for (const row of minutes) {
    const start = Math.floor(row[0] / (step * 1000)) * step * 1000;
    const last = out[out.length - 1];
    if (last && last[0] === start) {
      const high = toPrice8(row[2]) > toPrice8(last[2]) ? row[2] : last[2];
      const low = toPrice8(row[3]) < toPrice8(last[3]) ? row[3] : last[3];
      out[out.length - 1] = [start, last[1], high, low, row[4]];
    } else out.push([start, row[1], row[2], row[3], row[4]]);
  }
  return out;
}

/** Pure: the asset named in the query, if it is one this route serves. */
export function servedAsset(value: unknown): QuickAsset | null {
  const asset = String(value ?? "").trim().toUpperCase();
  return asset in QUICK_ASSETS && usesOtherExchanges(asset as QuickAsset) ? (asset as QuickAsset) : null;
}

type Fetch = (url: string) => Promise<unknown>;

/** Pure: any Quick Rounds coin named in the query, for the settlement chart. */
export function settleAsset(value: unknown): QuickAsset | null {
  const asset = String(value ?? "").trim().toUpperCase();
  return asset in QUICK_ASSETS ? (asset as QuickAsset) : null;
}

export function createQuickRoundsCandlesRouter(
  fetchJson: Fetch = getJson, now: () => number = () => Date.now(), mainnet: boolean = NETWORK.name === "mainnet",
): Router {
  const router = Router();
  // One read of the exchanges per coin at a time, shared by everyone watching it.
  const settled = new Map<QuickAsset, { at: number; work: Promise<{ minutes: Kline[]; source: string }> }>();

  const readSettle = async (asset: QuickAsset): Promise<{ minutes: Kline[]; source: string }> => {
    const { rule, sources } = settleUrls(asset, Math.floor(now() / 1000), mainnet);
    const answers = await Promise.all(sources.map(async ([name, url, parse]) => {
      try { return { name, klines: parse(await fetchJson(url)) }; } catch { return { name, klines: [] as Kline[] }; }
    }));
    if (rule === "coinbase-first") {
      const coinbase = answers.find((item) => item.name === "Coinbase")?.klines ?? [];
      const binance = answers.find((item) => item.name === "Binance")?.klines ?? [];
      return { minutes: coinbaseFirstKlines(coinbase, binance), source: coinbase.length > 0 ? "Coinbase" : "Binance" };
    }
    const names = sources.map(([name]) => name);
    return { minutes: middleKlines(answers.map((item) => item.klines)), source: `middle of ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` };
  };

  router.get("/settle", async (req, res) => {
    const asset = settleAsset(req.query.asset);
    if (!asset) return res.status(400).json({ error: "Name a Quick Rounds coin, like asset=BTC." });
    res.set("Cache-Control", "no-store");
    const step = Number(req.query.step ?? 60) === 300 ? 300 : 60;
    let entry = settled.get(asset);
    if (!entry || now() - entry.at >= SETTLE_CACHE_MS) {
      entry = { at: now(), work: readSettle(asset) };
      settled.set(asset, entry);
    }
    let result: { minutes: Kline[]; source: string };
    try { result = await entry.work; } catch { result = { minutes: [], source: "" }; }
    const klines = groupKlines(result.minutes, step).slice(-CHART_CANDLES);
    if (klines.length === 0) {
      settled.delete(asset);
      return res.status(502).json({ error: "The exchanges this coin settles on can't be read right now." });
    }
    res.set("X-Price-Source", result.source);
    return res.json(klines);
  });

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
