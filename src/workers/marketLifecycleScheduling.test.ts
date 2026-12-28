import test from "node:test";
import assert from "node:assert/strict";
import { buildMarketScanIds, cursorAfterScan, marketScanBudgetMs, orderMarketIdsFromCursor, nextMarketCursor, scanStopId, withOverdueFirst } from "./marketLifecycleScheduling.js";

test("scans at most the configured limit and continues from a saved cursor", () => {
  assert.deepEqual(buildMarketScanIds(1200, 501, 500), Array.from({ length: 500 }, (_, i) => i + 501));
});

test("wraps market scans at the final market without skipping IDs", () => {
  assert.deepEqual(buildMarketScanIds(5, 4, 4), [4, 5, 1, 2]);
});

test("scans every market when the total is below the limit", () => {
  assert.deepEqual(buildMarketScanIds(3, 2, 500), [2, 3, 1]);
});

test("orders payout candidates from a persistent cursor across the full market range", () => {
  assert.deepEqual(orderMarketIdsFromCursor([501, 502, 503, 504], 503, 1200), [503, 504, 501, 502]);
});

test("moves payout cursor past the last processed market and wraps", () => {
  assert.equal(nextMarketCursor(502, 1200), 503);
  assert.equal(nextMarketCursor(1200, 1200), 1);
});

test("handles an empty market set safely", () => {
  assert.deepEqual(buildMarketScanIds(0, 1, 500), []);
  assert.deepEqual(orderMarketIdsFromCursor([], 1, 0), []);
  assert.equal(nextMarketCursor(1, 0), 1);
});

test("batch gas: double the estimate plus 400,000 per market, capped at 10 million", async () => {
  const { batchGasLimit } = await import("./marketLifecycleScheduling.js");
  assert.equal(batchGasLimit(150_000n, 1), 700_000n);
  assert.equal(batchGasLimit(500_000n, 4), 2_600_000n);
  assert.equal(batchGasLimit(3_000_000n, 50), 10_000_000n);
});

test("the market reading budget defaults to 300 s and stays between 60 and 480 s", () => {
  assert.equal(marketScanBudgetMs({}), 300_000);
  assert.equal(marketScanBudgetMs({ LIFECYCLE_SCAN_BUDGET_SECONDS: "200" }), 200_000);
  assert.equal(marketScanBudgetMs({ LIFECYCLE_SCAN_BUDGET_SECONDS: "5" }), 60_000);
  assert.equal(marketScanBudgetMs({ LIFECYCLE_SCAN_BUDGET_SECONDS: "9000" }), 480_000);
  assert.equal(marketScanBudgetMs({ LIFECYCLE_SCAN_BUDGET_SECONDS: "soon" }), 300_000);
});

test("a run that stops early is picked up where it stopped; a full run moves past its last market", () => {
  const scanIds = buildMarketScanIds(2600, 294, 500);
  assert.equal(cursorAfterScan(scanIds, 512, 2600), 512);
  assert.equal(cursorAfterScan(scanIds, null, 2600), 794);
  assert.equal(cursorAfterScan([2599, 2600], null, 2600), 1);
});

test("overdue markets are read first and not twice, and ids out of range are left out", () => {
  assert.deepEqual(withOverdueFirst([2507, 2488, 2507, 0, 9999], [1023, 1024, 2488, 1025], 2614), {
    ids: [2507, 2488, 1023, 1024, 1025],
    overdueCount: 2,
  });
  assert.deepEqual(withOverdueFirst([], [5, 6], 10), { ids: [5, 6], overdueCount: 0 });
});

test("a time-budget stop among the overdue markets keeps the loop's place where the run began", () => {
  const scanIds = [1023, 1024, 1025];
  const { ids, overdueCount } = withOverdueFirst([2507, 2488], scanIds, 2614);
  assert.equal(scanStopId(ids, 1, overdueCount, scanIds), 1023);
  assert.equal(scanStopId(ids, 3, overdueCount, scanIds), 1024);
  assert.equal(cursorAfterScan(scanIds, scanStopId(ids, 0, overdueCount, scanIds), 2614), 1023);
});
