import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { quickRoundPoints, quickCapped, quickContracts, QUICK_DAILY_CAP } = await import("./quickRoundsPoints.js");
const { qualifiesAsEarlyTester, EARLY_TESTER_MIN_SETTLED } = await import("./earlyTesters.js");
const { badgesFor } = await import("./engagementRules.js");
const { CAPPED_TYPES, BOOSTED_TYPES } = await import("./pointsEngine.js");
const { ALL_POINT_EVENT_TYPES } = await import("./pointsStore.js");

test("a Quick Round: 2 for playing, 5 when right", () => {
  assert.equal(quickRoundPoints(false), 2);
  assert.equal(quickRoundPoints(true), 5);
});

test("Quick Rounds give at most 100 a day, and never more than the overall cap leaves", () => {
  assert.equal(QUICK_DAILY_CAP, 100);
  assert.equal(quickCapped(5, 0, 500), 5);
  assert.equal(quickCapped(5, 97, 500), 3);
  assert.equal(quickCapped(5, 100, 500), 0);
  assert.equal(quickCapped(5, 10, 2), 2);
  assert.equal(quickCapped(5, 10, 0), 0);
});

test("Quick Rounds points count toward the daily cap, can be boosted and are a stored event type", () => {
  assert.ok((CAPPED_TYPES as readonly string[]).includes("QUICK_ROUND"));
  assert.ok((BOOSTED_TYPES as readonly string[]).includes("QUICK_ROUND"));
  assert.ok((ALL_POINT_EVENT_TYPES as readonly string[]).includes("QUICK_ROUND"));
});

test("testnet: a configured address wins for its asset; unset or invalid ones keep the public testnet contract", () => {
  const bnb = "0x1111111111111111111111111111111111111111";
  const env = { QUICK_ROUNDS_ADDRESS: "0x2222222222222222222222222222222222222222", QUICK_ROUNDS_ETH_ADDRESS: "nope", QUICK_ROUNDS_BNB_ADDRESS: bnb } as NodeJS.ProcessEnv;
  const list = quickContracts(env);
  assert.deepEqual(list.map((item) => item.asset), ["BTC", "ETH", "GOLD", "SOL", "BNB"]);
  assert.equal(list[0]!.address, "0x2222222222222222222222222222222222222222");
  assert.equal(list[1]!.address, "0x053Fcfb3909CdA25eAAbeb3dA515e04a19e0F674");
  assert.equal(list[4]!.address, bnb);
  // BNB has no public testnet contract yet, so it is read only once its address is set.
  assert.deepEqual(quickContracts({} as NodeJS.ProcessEnv).map((item) => item.asset), ["BTC", "ETH", "GOLD", "SOL"]);
});

test("Early Tester: 5 or more settled predictions, shown as a badge", () => {
  assert.equal(EARLY_TESTER_MIN_SETTLED, 5);
  assert.equal(qualifiesAsEarlyTester(4), false);
  assert.equal(qualifiesAsEarlyTester(5), true);
  const base = { predictions: 0, settled: 0, wins: 0, bestStreak: 0, underdogWins: 0, bestCategoryWins: 0, practicePicks: 0 };
  assert.ok(badgesFor({ ...base, earlyTester: true }).some((badge) => badge.id === "early-tester"));
  assert.ok(!badgesFor(base).some((badge) => badge.id === "early-tester"));
});
