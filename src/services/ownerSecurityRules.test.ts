import { test } from "node:test";
import assert from "node:assert/strict";
import { disputeTimes, expectedGatewayFor, formatUsd8, isoFromSeconds, nonZero, quickRoundAlerts } from "./ownerSecurityRules.js";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const minutesAgo = (minutes: number) => NOW - minutes * 60_000;

test("a dispute's 48-hour target and 7-day timeout count from when it was filed", () => {
  const filed = Date.parse("2026-12-20T08:00:00Z") / 1000;
  assert.deepEqual(disputeTimes(filed), {
    filedAt: "2026-12-20T08:00:00.000Z",
    targetAt: "2026-12-22T08:00:00.000Z",
    timeoutAt: "2026-12-27T08:00:00.000Z",
  });
});

test("Quick Rounds alerts grow with the age of the last price", () => {
  assert.deepEqual(quickRoundAlerts({ lastRecordedAtMs: minutesAgo(4), paused: false }, NOW), []);
  assert.match(quickRoundAlerts({ lastRecordedAtMs: minutesAgo(20), paused: false }, NOW)[0], /20 min.*bot may be stopped/);
  assert.match(quickRoundAlerts({ lastRecordedAtMs: minutesAgo(40), paused: false }, NOW)[0], /refund/);
  assert.match(quickRoundAlerts({ lastRecordedAtMs: minutesAgo(180), paused: false }, NOW)[0], /AUD-L6/);
  assert.deepEqual(quickRoundAlerts({ lastRecordedAtMs: minutesAgo(1), paused: true }, NOW), ["Bets are paused."]);
  // An older contract with no price record: nothing to judge.
  assert.deepEqual(quickRoundAlerts({ lastRecordedAtMs: null, paused: null }, NOW), []);
});

test("the agent gateway is expected only on its targets, and only once the Agent Allowance is deployed", () => {
  const allowance = "0x1111111111111111111111111111111111111111";
  for (const key of ["marketManager", "positionExchange", "parlay", "quickRoundsBTC"]) assert.equal(expectedGatewayFor(key, allowance), allowance);
  for (const key of ["verify", "rewardsPot", "results", "agentAllowance"]) assert.equal(expectedGatewayFor(key, allowance), null);
  assert.equal(expectedGatewayFor("marketManager", null), null);
});

test("chain values are shown as read, with zero meaning none", () => {
  assert.equal(nonZero("0x0000000000000000000000000000000000000000"), null);
  assert.equal(nonZero("0x1111111111111111111111111111111111111111"), "0x1111111111111111111111111111111111111111");
  assert.equal(isoFromSeconds(0n), null);
  assert.equal(isoFromSeconds(1_766_491_200n), "2025-12-23T12:00:00.000Z");
  assert.equal(formatUsd8(9_734_512_345_678n), "$97,345.12");
  assert.equal(formatUsd8(5_000_000n), "$0.05");
});
