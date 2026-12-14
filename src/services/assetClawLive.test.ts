import { strict as assert } from "node:assert";
import test from "node:test";
import { minuteUsdPoints } from "./assetClaw.js";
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

test("1-minute pool candles become US dollar prices at each minute's close", () => {
  // token1 of the pool: prices invert. Latest pool price 1/0.5 = 2 units, worth $4, so $2 per unit.
  const points = minuteUsdPoints([{ t: NOW - 3 * M, c: 1 }, { t: NOW - 2 * M, c: 0.5 }], false, 4, NOW);
  assert.deepEqual(points, [{ t: NOW - 2 * M, usd: 2 }, { t: NOW - M, usd: 4 }]);
  assert.deepEqual(minuteUsdPoints([], true, 4, NOW), []);
  assert.deepEqual(minuteUsdPoints([{ t: NOW - M, c: 1 }], true, null, NOW), []);
});
