import test from "node:test";
import assert from "node:assert/strict";
import {
  PERIOD_MS, chargedPeriods, clampFrom, formatCents, isPaidPlan, launchOffer, newExpiry, planAccess, planOrFree, plansFor, priceAtomic, priceCents,
} from "./apiPlans.js";

const MAINNET = plansFor("mainnet");
const TESTNET = plansFor("testnet");

test("mainnet plans: Free, Starter $15, Builder $49, Pro $199 with their limits", () => {
  assert.deepEqual(Object.values(MAINNET).map((p) => [p.name, p.monthlyPrice, p.dailyLimit, p.perMinute]), [
    ["free", 0, 1_000, 30], ["starter", 15, 10_000, 120], ["builder", 49, 50_000, 300], ["pro", 199, 250_000, 1_200],
  ]);
  // Every plan allows more per day than per minute, and each step up gives more.
  for (const p of Object.values(MAINNET)) assert.ok(p.dailyLimit > p.perMinute);
  assert.ok(MAINNET.starter.dailyLimit > MAINNET.free.dailyLimit && MAINNET.pro.dailyLimit > MAINNET.builder.dailyLimit);
});

test("testnet keeps the roomier free plan it always had", () => {
  assert.equal(TESTNET.free.dailyLimit, 5_000);
  assert.equal(TESTNET.free.perMinute, 60);
  assert.equal(TESTNET.pro.monthlyPrice, 199);
});

test("prices are exact; 12 months cost 10", () => {
  const at = Date.UTC(2027, 0, 1);
  assert.equal(priceAtomic("starter", 1, 6, at, MAINNET, null), 15_000_000n);
  assert.equal(priceAtomic("builder", 3, 6, at, MAINNET, null), 147_000_000n);
  assert.equal(priceAtomic("pro", 12, 18, at, MAINNET, null), 1_990n * 10n ** 18n);
  assert.equal(chargedPeriods(12), 10);
  assert.equal(chargedPeriods(6), 6);
  assert.throws(() => priceAtomic("builder", 2, 6, at, MAINNET, null), /1, 3, 6 or 12/);
  assert.throws(() => priceAtomic("builder", 1, 1, at, MAINNET, null), /decimals/);
});

test("the launch offer discounts Starter and Builder only, and only while it runs", () => {
  const until = Date.UTC(2027, 2, 31);
  const offer = { percent: 50, until };
  assert.equal(priceCents("starter", 1, until - 1, MAINNET, offer), 750);
  assert.equal(formatCents(750), "7.50");
  assert.equal(priceAtomic("starter", 1, 6, until, MAINNET, offer), 7_500_000n);
  assert.equal(priceCents("builder", 12, until - 1, MAINNET, offer), 24_500);
  assert.equal(priceCents("pro", 1, until - 1, MAINNET, offer), 19_900);
  assert.equal(priceCents("starter", 1, until + 1, MAINNET, offer), 1_500);
  assert.equal(formatCents(1_500), "15");
});

test("launch offer settings: off unless both are valid", () => {
  assert.equal(launchOffer({}), null);
  assert.equal(launchOffer({ API_LAUNCH_DISCOUNT_PERCENT: "50" }), null);
  assert.equal(launchOffer({ API_LAUNCH_DISCOUNT_PERCENT: "95", API_LAUNCH_DISCOUNT_UNTIL: "2027-03-31" }), null);
  assert.equal(launchOffer({ API_LAUNCH_DISCOUNT_PERCENT: "50", API_LAUNCH_DISCOUNT_UNTIL: "soon" }), null);
  assert.deepEqual(launchOffer({ API_LAUNCH_DISCOUNT_PERCENT: "50", API_LAUNCH_DISCOUNT_UNTIL: "2027-03-31T23:59:59Z" }), { percent: 50, until: Date.UTC(2027, 2, 31, 23, 59, 59) });
});

test("free plan on mainnet: 7 days of history, odds 1 hour behind, indicators 24 hours behind; paid plans and testnet see everything", () => {
  assert.deepEqual(planAccess("free", "mainnet"), { historyDays: 7, oddsDelayMinutes: 60, indicatorDelayHours: 24 });
  assert.deepEqual(planAccess("starter", "mainnet"), { historyDays: 90, oddsDelayMinutes: 0, indicatorDelayHours: 0 });
  assert.equal(planAccess("pro", "mainnet").historyDays, null);
  assert.deepEqual(planAccess("free", "testnet"), { historyDays: null, oddsDelayMinutes: 0, indicatorDelayHours: 0 });
  const now = Date.UTC(2027, 0, 31);
  const asked = new Date(Date.UTC(2026, 0, 1));
  assert.equal(clampFrom(asked, planAccess("free", "mainnet"), now).getTime(), now - 7 * 86_400_000);
  assert.equal(clampFrom(asked, planAccess("pro", "mainnet"), now), asked);
});

test("buying the same plan extends it; a different plan starts now", () => {
  const now = 1_000_000;
  const current = { plan: "builder" as const, expiresAt: now + 10 * 86_400_000 };
  assert.equal(newExpiry({ now, months: 1, plan: "builder", current }), current.expiresAt + PERIOD_MS);
  assert.equal(newExpiry({ now, months: 3, plan: "pro", current }), now + 3 * PERIOD_MS);
  assert.equal(newExpiry({ now, months: 12, plan: "starter", current: null }), now + 12 * PERIOD_MS);
});

test("unknown or missing plans fall back to free; only the three paid plans can be bought", () => {
  assert.equal(planOrFree("starter", MAINNET), MAINNET.starter);
  assert.equal(planOrFree("gold", MAINNET), MAINNET.free);
  assert.equal(planOrFree("toString", MAINNET), MAINNET.free);
  assert.equal(planOrFree(null, MAINNET), MAINNET.free);
  assert.equal(isPaidPlan("starter"), true);
  assert.equal(isPaidPlan("free"), false);
  assert.equal(isPaidPlan("enterprise"), false);
});
