import assert from "node:assert/strict";
import { test } from "node:test";
import { isActionableVerifyVote, isResolutionStillUseful, shouldAskForManualCheck, VALIDATOR_WINDOW_MS, VERIFY_VOTING_WINDOW_MS } from "./resolutionPolicy.js";

test("old markets are dropped one day after Verify's 48-hour voting deadline", () => {
  const closes = Date.parse("2026-11-10T12:00:00Z");
  assert.equal(isResolutionStillUseful(closes, closes + VALIDATOR_WINDOW_MS + 3_600_000), true);
  assert.equal(isResolutionStillUseful(closes, closes + 60 * 3_600_000), true);
  assert.equal(isResolutionStillUseful(closes, closes + 71 * 3_600_000), true);
  assert.equal(isResolutionStillUseful(closes, closes + 72 * 3_600_000 + 1), false);
  assert.equal(isResolutionStillUseful(Number.NaN), false);
});

test("validators are asked to check by hand only after the delay", () => {
  const resolves = Date.parse("2026-11-10T12:00:00Z");
  assert.equal(shouldAskForManualCheck(resolves, resolves + 10 * 60_000, {}), false);
  assert.equal(shouldAskForManualCheck(resolves, resolves + 31 * 60_000, {}), true);
  assert.equal(shouldAskForManualCheck(resolves, resolves + 10 * 60_000, { MARKET_RESOLUTION_MANUAL_ALERT_MINUTES: "5" }), true);
});

test("Verify voting uses the on-chain 48-hour period", () => {
  assert.equal(VERIFY_VOTING_WINDOW_MS, 48 * 60 * 60 * 1000);
  assert.equal(VALIDATOR_WINDOW_MS, VERIFY_VOTING_WINDOW_MS);
});

test("only a CLOSED market with a linked VOTING Verify question is actionable", () => {
  assert.equal(isActionableVerifyVote(1, 12n, 1), true);
  assert.equal(isActionableVerifyVote(0, 12n, 1), false);
  assert.equal(isActionableVerifyVote(1, 0n, 1), false);
  assert.equal(isActionableVerifyVote(1, 12n, 2), false);
  assert.equal(isActionableVerifyVote(1, 12n, 3), false);
});
