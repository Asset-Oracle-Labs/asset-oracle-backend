import assert from "node:assert/strict";
import { test } from "node:test";
import { includesFinished, shownInPublicList } from "./publicListWindow.js";

const now = Date.parse("2026-12-29T09:00:00Z");
const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60_000).toISOString();

test("finished markets leave the public list 7 days after they close", () => {
  for (const status of ["SETTLED", "REFUNDABLE", "CANCELLED", "settled"]) {
    assert.equal(shownInPublicList({ onchainLifecycleStatus: status, closesAt: daysAgo(6.9) }, now), true, status);
    assert.equal(shownInPublicList({ onchainLifecycleStatus: status, closesAt: daysAgo(7.1) }, now), false, status);
  }
});

test("markets that can still change stay, however old", () => {
  for (const status of ["OPEN", "CLOSED", "DISPUTED", "ARBITRATION", "UNKNOWN", null, undefined]) {
    assert.equal(shownInPublicList({ onchainLifecycleStatus: status, closesAt: daysAgo(40) }, now), true, String(status));
  }
});

test("a finished market with no readable close time stays", () => {
  assert.equal(shownInPublicList({ onchainLifecycleStatus: "SETTLED", closesAt: null }, now), true);
  assert.equal(shownInPublicList({ onchainLifecycleStatus: "SETTLED", closesAt: "not a date" }, now), true);
});

test("?include=finished or all asks for the whole list", () => {
  assert.equal(includesFinished("finished"), true);
  assert.equal(includesFinished(" ALL "), true);
  assert.equal(includesFinished(undefined), false);
  assert.equal(includesFinished("open"), false);
  assert.equal(includesFinished(["finished"]), false);
});
