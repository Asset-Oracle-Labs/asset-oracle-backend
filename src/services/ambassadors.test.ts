import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const {
  ambassadorBoostPoints, ambassadorExclusion, cleanLabel, parseBoostPercent, toAmbassadorRow, toReferredUser, ACTIVE_DAYS,
} = await import("./ambassadors.js");
const { badgesFor } = await import("./engagementRules.js");
const { ALL_POINT_EVENT_TYPES } = await import("./pointsStore.js");
const { CAPPED_TYPES } = await import("./pointsEngine.js");
const { POINTS_FOR } = await import("./walletNotifications.js");

test("the boost is a whole percentage of the award, rounded down, and off at 0", () => {
  assert.equal(ambassadorBoostPoints(20, 25), 5);
  assert.equal(ambassadorBoostPoints(71, 10), 7);
  assert.equal(ambassadorBoostPoints(3, 25), 0);
  assert.equal(ambassadorBoostPoints(20, 0), 0);
  assert.equal(ambassadorBoostPoints(0, 50), 0);
  assert.equal(ambassadorBoostPoints(40, 250), 40, "never more than 100%");
});

test("the boost setting takes whole numbers from 0 to 100 only", () => {
  assert.equal(parseBoostPercent(0), 0);
  assert.equal(parseBoostPercent("25"), 25);
  assert.equal(parseBoostPercent(100), 100);
  for (const bad of [-1, 101, 12.5, "abc", "", null, undefined]) assert.throws(() => parseBoostPercent(bad), /whole number from 0 to 100/);
});

test("the owner's note is tidied and kept short", () => {
  assert.equal(cleanLabel("  @dreazy_fan   (X) <script> "), "@dreazy_fan X script");
  assert.equal(cleanLabel("Adaeze Okafor"), "Adaeze Okafor");
  assert.equal(cleanLabel("x".repeat(80)).length, 40);
  assert.equal(cleanLabel(42), "");
});

test("only a valid wallet can be an ambassador", () => {
  assert.equal(ambassadorExclusion("not-a-wallet"), "Enter a valid wallet address.");
  assert.equal(ambassadorExclusion("0x1111111111111111111111111111111111111111"), null);
});

test("an ambassador gets the Ambassador badge first on their profile", () => {
  const stats = { predictions: 1, settled: 0, wins: 0, bestStreak: 0, underdogWins: 0, bestCategoryWins: 0, practicePicks: 0 };
  assert.deepEqual(badgesFor({ ...stats, ambassador: true, earlyTester: true }).map((badge) => badge.id).slice(0, 2), ["ambassador", "early-tester"]);
  assert.equal(badgesFor(stats).some((badge) => badge.id === "ambassador"), false);
});

test("the ambassador boost is a known, capped points kind with a label", () => {
  assert.ok((ALL_POINT_EVENT_TYPES as readonly string[]).includes("AMBASSADOR_BOOST"));
  assert.ok((CAPPED_TYPES as readonly string[]).includes("AMBASSADOR_BOOST"), "counts toward the 500 a day");
  assert.equal(POINTS_FOR.AMBASSADOR_BOOST, "the ambassador boost");
});

test("a referred wallet is active only when verified and it predicted in the last 30 days", () => {
  const now = Date.parse("2026-12-21T10:00:00Z");
  const recent = new Date(now - 5 * 86_400_000);
  const old = new Date(now - (ACTIVE_DAYS + 1) * 86_400_000);
  const base = { wallet: "0xabc", attributed_at: "2026-12-01T00:00:00Z", qualified_at: "2026-12-02T00:00:00Z" };
  assert.equal(toReferredUser({ ...base, status: "QUALIFIED", last_at: recent }, now).active, true);
  assert.equal(toReferredUser({ ...base, status: "QUALIFIED", last_at: old }, now).active, false);
  assert.equal(toReferredUser({ ...base, status: "FLAGGED", last_at: recent }, now).active, false);
  assert.equal(toReferredUser({ ...base, status: "PENDING_PREDICTION", qualified_at: null, last_at: null }, now).verifiedAt, null);
});

test("report rows turn database numbers into numbers", () => {
  const row = toAmbassadorRow({ wallet: "0xabc", label: "Ada", added_at: "2026-12-21T09:00:00Z", verified: "7", verified_month: "2", pending: "1", flagged: "0", active_referred: "5", referral_points: "140", season_points: "320", boost_points: "35" });
  assert.deepEqual(row, {
    wallet: "0xabc", label: "Ada", addedAt: "2026-12-21T09:00:00.000Z", verifiedReferrals: 7, verifiedThisMonth: 2, pendingReferrals: 1,
    flaggedReferrals: 0, activeReferred: 5, referralPoints: 140, seasonPoints: 320, boostPoints: 35,
  });
});
