import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayIsOver, daysFrom, defiLlamaDailyTvl, defiLlamaDailyVolumes, explorerDailyTransactions, isAssetChainNetworkMetric,
  median, pickDays,
} from "./assetChainNetwork.js";

test("daysFrom lists every UTC day, both ends included, and refuses bad ranges", () => {
  assert.deepEqual(daysFrom("2026-12-30", "2027-01-02"), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  assert.deepEqual(daysFrom("2026-12-27", "2026-12-27"), ["2026-12-27"]);
  assert.throws(() => daysFrom("2026-12-28", "2026-12-27"), /not be before/);
  assert.throws(() => daysFrom("27 Dec", "2026-12-27"), /YYYY-MM-DD/);
  assert.throws(() => daysFrom("2026-01-01", "2026-03-01"), /At most/);
});

test("dayIsOver waits for the day to end and the source to settle", () => {
  const end = Date.parse("2026-12-28T00:00:00Z");
  assert.equal(dayIsOver("2026-12-27", end - 1, 0), false);
  assert.equal(dayIsOver("2026-12-27", end, 0), true);
  assert.equal(dayIsOver("2026-12-27", end + 29 * 60_000, 30 * 60_000), false);
  assert.equal(dayIsOver("2026-12-27", end + 30 * 60_000, 30 * 60_000), true);
});

test("explorerDailyTransactions reads the Blockscout chart", () => {
  const chart = { chart_data: [
    { date: "2026-12-23", transaction_count: 4089 },
    { date: "2026-12-22", transaction_count: "3870" },
    { date: "bad", transaction_count: 1 },
    { date: "2026-12-21", transaction_count: -5 },
  ] };
  const byDay = explorerDailyTransactions(chart);
  assert.equal(byDay.get("2026-12-23"), 4089);
  assert.equal(byDay.get("2026-12-22"), 3870);
  assert.equal(byDay.has("2026-12-21"), false);
  assert.equal(byDay.size, 2);
  assert.throws(() => explorerDailyTransactions({ items: [] }), /unexpected/);
});

test("defiLlamaDailyVolumes and defiLlamaDailyTvl date points by their UTC day", () => {
  const volumes = defiLlamaDailyVolumes({ totalDataChart: [[1797465600, 52], [1797552000, 1.17], ["x", 3]] });
  assert.equal(volumes.get("2026-12-17"), 52);
  assert.equal(volumes.get("2026-12-18"), 1.17);
  assert.equal(volumes.size, 2);
  assert.throws(() => defiLlamaDailyVolumes({}), /unexpected/);
  const tvl = defiLlamaDailyTvl([{ date: 1797984000, tvl: 80090 }, { date: 1798070400, tvl: 78977 }]);
  assert.equal(tvl.get("2026-12-23"), 80090);
  assert.equal(tvl.get("2026-12-24"), 78977);
  assert.throws(() => defiLlamaDailyTvl({ tvl: 1 }), /unexpected/);
});

test("pickDays refuses a day the source has not filed, unless a later day shows it had none", () => {
  const byDay = new Map([["2026-12-13", 31], ["2026-12-15", 63], ["2026-12-16", 7501]]);
  assert.deepEqual(pickDays(byDay, "2026-12-15", "2026-12-16", "DefiLlama"), [{ date: "2026-12-15", value: 63 }, { date: "2026-12-16", value: 7501 }]);
  assert.throws(() => pickDays(byDay, "2026-12-14", "2026-12-14", "DefiLlama"), /no figure for 2026-12-14/);
  assert.deepEqual(pickDays(byDay, "2026-12-14", "2026-12-14", "DefiLlama", true), [{ date: "2026-12-14", value: 0 }]);
  // Nothing filed after the day yet: not known to be zero.
  assert.throws(() => pickDays(byDay, "2026-12-17", "2026-12-17", "DefiLlama", true), /no figure/);
});

test("median takes the middle day, so one big swap does not set the line", () => {
  assert.equal(median([31, 63, 7501, 52, 1.17, 36896, 140]), 63);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.throws(() => median([]), /No values/);
});

test("only the three network metrics are known", () => {
  assert.equal(isAssetChainNetworkMetric("transactions"), true);
  assert.equal(isAssetChainNetworkMetric("dex_volume_usd"), true);
  assert.equal(isAssetChainNetworkMetric("tvl_usd"), true);
  assert.equal(isAssetChainNetworkMetric("wallets"), false);
});
