import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { carryoverPlan, applyTestnetPointsCarryover, CARRYOVER_EVENT_TYPE } = await import("./testnetCarryover.js");
const { ALL_POINT_EVENT_TYPES, SEASON_EXCLUDED_TYPES } = await import("./pointsStore.js");
const { CAPPED_TYPES, BOOSTED_TYPES } = await import("./pointsEngine.js");
const { POINTS_FOR } = await import("./walletNotifications.js");

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const TEAM = "0x" + "c".repeat(40);

test("carryover plan keeps listed wallets with points, lowercases them, and leaves out team wallets and bad entries", () => {
  const plan = carryoverPlan(new Map([[A.toUpperCase().replace("0X", "0x"), 754], [B, 12], [TEAM, 400], ["0x123", 50], [`0x${"d".repeat(40)}`, 0]]), (wallet) => wallet === TEAM);
  assert.deepEqual(plan.upsert, [{ wallet: A, points: 754 }, { wallet: B, points: 12 }]);
  assert.deepEqual(plan.keep, [A, B]);
});

test("carryover never runs off mainnet", async () => {
  assert.equal(await applyTestnetPointsCarryover({ name: "testnet" }), null);
});

test("carried points count all-time only: a known type, out of seasons, the daily cap and the booster", () => {
  assert.ok((ALL_POINT_EVENT_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.ok((SEASON_EXCLUDED_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.ok(!(CAPPED_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.ok(!(BOOSTED_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.equal(POINTS_FOR[CARRYOVER_EVENT_TYPE], "your testnet points");
});
