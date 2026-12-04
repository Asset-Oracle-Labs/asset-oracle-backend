import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { predictionPoints, lagosDay, streakLength, streakPoints, capped, DAILY_CAP } = await import("./pointsEngine.js");
const { tierFor, seasonOf } = await import("./pointsStore.js");
const { boosterDecision, boosterSettings } = await import("./holderBooster.js");

test("a settled prediction: 10, plus 1 per whole unit up to 50, plus 10 when right; nothing under 1 unit", () => {
  assert.equal(predictionPoints(0.5, true), 0);
  assert.equal(predictionPoints(1, false), 11);
  assert.equal(predictionPoints(5.9, true), 25);
  assert.equal(predictionPoints(500, true), 70);
  assert.equal(predictionPoints(500, false), 60);
});

test("streaks: days in a row ending on the day, at most 7, 5 points a day", () => {
  const days = new Set(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
  assert.equal(streakLength(days, "2026-12-04"), 4);
  assert.equal(streakLength(days, "2026-12-06"), 0);
  assert.equal(streakLength(new Set(Array.from({ length: 10 }, (_, i) => `2026-11-${String(20 + i).padStart(2, "0")}`)), "2026-11-29"), 7);
  assert.equal(streakPoints(4), 20);
  assert.equal(streakPoints(9), 35);
  assert.equal(lagosDay(Date.UTC(2026, 11, 4, 23, 30)), "2026-12-05"); // 00:30 in Lagos
});

test("daily cap of 500", () => {
  assert.equal(DAILY_CAP, 500);
  assert.equal(capped(70, 0), 70);
  assert.equal(capped(70, 480), 20);
  assert.equal(capped(70, 500), 0);
  assert.equal(capped(70, 900), 0);
});

test("tiers and seasons", () => {
  assert.deepEqual(tierFor(0), { tier: null, next: "Bronze", pointsToNext: 100 });
  assert.deepEqual(tierFor(100), { tier: "Bronze", next: "Silver", pointsToNext: 900 });
  assert.deepEqual(tierFor(5_000), { tier: "Gold", next: "Diamond", pointsToNext: 15_000 });
  assert.deepEqual(tierFor(25_000), { tier: "Diamond", next: null, pointsToNext: null });
  assert.equal(seasonOf(Date.UTC(2026, 10, 30, 23, 30)), "2026-12"); // 00:30 on 1 December in Lagos
});

test("booster: either holding is enough; a failed check alone decides nothing", () => {
  assert.equal(boosterDecision({ holds: true }, null), true);
  assert.equal(boosterDecision(null, { holds: true }), true);
  assert.equal(boosterDecision({ holds: false }, { holds: false }), false);
  assert.equal(boosterDecision({ holds: false }, null), null);
  assert.equal(boosterSettings({}).shalomMin, 100_000);
  assert.equal(boosterSettings({ POINTS_BOOSTER_ENABLED: "false" }).on, false);
});
