import assert from "node:assert/strict";
import { test } from "node:test";
import { isResolutionStillUseful, shouldAskForManualCheck, VALIDATOR_WINDOW_MS } from "./resolutionPolicy.js";

test("old markets are dropped one day after the latest possible vote deadline (37 hours with the night rule)", () => {
  const closes = Date.parse("2026-11-10T12:00:00Z");
  assert.equal(isResolutionStillUseful(closes, closes + VALIDATOR_WINDOW_MS + 3_600_000), true);
  assert.equal(isResolutionStillUseful(closes, closes + 60 * 3_600_000), true);
  assert.equal(isResolutionStillUseful(closes, closes + 62 * 3_600_000), false);
  assert.equal(isResolutionStillUseful(Number.NaN), false);
});

test("validators are asked to check by hand only after the delay", () => {
  const resolves = Date.parse("2026-11-10T12:00:00Z");
  assert.equal(shouldAskForManualCheck(resolves, resolves + 10 * 60_000, {}), false);
  assert.equal(shouldAskForManualCheck(resolves, resolves + 31 * 60_000, {}), true);
  assert.equal(shouldAskForManualCheck(resolves, resolves + 10 * 60_000, { MARKET_RESOLUTION_MANUAL_ALERT_MINUTES: "5" }), true);
});

test("sports markets give validators 4 hours after close", async () => {
  const { validatorWindowMs } = await import("./resolutionPolicy.js");
  assert.equal(validatorWindowMs("api-nba"), 4 * 3_600_000);
  assert.equal(validatorWindowMs("football-data"), 4 * 3_600_000);
  assert.equal(validatorWindowMs("coingecko"), 3 * 3_600_000);
});

test("the vote deadline shown to validators follows the night rule", async () => {
  const { validatorWindowMs } = await import("./resolutionPolicy.js");
  const close = Date.parse("2026-11-22T19:50:00Z");
  assert.equal(close + validatorWindowMs("football-data", close), Date.parse("2026-11-23T10:00:00Z"));
  assert.equal(validatorWindowMs("coingecko", Date.parse("2026-11-22T18:00:00Z")), 3 * 3_600_000);
});
