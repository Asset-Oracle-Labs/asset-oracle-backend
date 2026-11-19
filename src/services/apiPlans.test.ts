import test from "node:test";
import assert from "node:assert/strict";
import { API_PLANS, PERIOD_MS, newExpiry, planOrFree, priceAtomic } from "./apiPlans.js";

test("plan prices are exact whole-token amounts", () => {
  assert.equal(priceAtomic("builder", 1, 6), 19_000_000n);
  assert.equal(priceAtomic("pro", 12, 18), 948n * 10n ** 18n);
  assert.throws(() => priceAtomic("builder", 2, 6), /1, 3, 6 or 12/);
});

test("buying the same plan extends it; a different plan starts now", () => {
  const now = 1_000_000;
  const current = { plan: "builder" as const, expiresAt: now + 10 * 86_400_000 };
  assert.equal(newExpiry({ now, months: 1, plan: "builder", current }), current.expiresAt + PERIOD_MS);
  assert.equal(newExpiry({ now, months: 3, plan: "pro", current }), now + 3 * PERIOD_MS);
  assert.equal(newExpiry({ now, months: 1, plan: "builder", current: null }), now + PERIOD_MS);
});

test("unknown or missing plans fall back to free", () => {
  assert.equal(planOrFree("pro"), API_PLANS.pro);
  assert.equal(planOrFree("gold"), API_PLANS.free);
  assert.equal(planOrFree(null), API_PLANS.free);
});
