import { strict as assert } from "node:assert";
import test from "node:test";
import { parseCandles, trendFromHistory } from "./assetClaw.js";
import { liveSeries } from "./assetClawLive.js";

const M = 60_000;
const NOW = Date.UTC(2026, 11, 14, 20, 0);

test("the live chart has one price every 30 seconds over the last hour, ending on the latest", () => {
  const series = liveSeries([{ t: NOW - 90 * M, usd: 1 }, { t: NOW - 30 * M, usd: 2 }, { t: NOW, usd: 3 }], NOW)!;
  assert.equal(series.trend.length, 120);
  assert.equal(series.trend[0], 1); // carried from before the hour
  assert.equal(series.trend[59], 2); // 30 minutes in
  assert.equal(series.trend[119], 3);
  assert.equal(series.change, 200);
});

test("steps before the first known price take that price, and no price means no chart", () => {
  const series = liveSeries([{ t: NOW - 61_000, usd: 2 }, { t: NOW - 1_000, usd: 4 }], NOW)!;
  assert.equal(series.trend[0], 2);
  assert.equal(series.trend[118], 2);
  assert.equal(series.trend[119], 4);
  assert.equal(liveSeries([], NOW), null);
  assert.equal(liveSeries([{ t: NOW + M, usd: 1 }], NOW), null); // future points are ignored
});

test("AssetClaw's US dollar token candles (ISO start times, prices in dollars) parse and chart", () => {
  // The shape in AssetClaw's integration outline (14 Dec 2026): getJson hands over the data list.
  const candles = parseCandles([
    { t: "2026-12-14T18:00:00.000Z", o: 0.0000424, h: 0.0000437, l: 0.0000424, c: 0.0000424, volUsd: 6.61, trades: 1, quoteUsd: 0.001485 },
    { t: "2026-12-14T19:00:00.000Z", o: 0.0000424, h: 0.0000437, l: 0.0000424, c: 0.0000437, volUsd: 6.83, trades: 1, quoteUsd: 0.001485 },
  ]);
  assert.deepEqual(candles.map((candle) => candle.c), [0.0000424, 0.0000437]);
  assert.equal(candles[0].t, Date.UTC(2026, 11, 14, 18));
  const chart = trendFromHistory(candles.map((candle) => ({ t: candle.t, priceUsd: candle.c })), NOW, 0.0000437)!;
  assert.equal(chart.trend.length, 2); // the hours before the first candle are left out
  assert.equal(chart.trend[chart.trend.length - 1], 0.0000437);
});
