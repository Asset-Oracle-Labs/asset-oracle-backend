import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const rules = await import("./rewardsRules.js");
const { computeWeekEarnings } = await import("./rewardsProgramme.js");
const { ALL_POINT_EVENT_TYPES } = await import("./pointsStore.js");
const { CAPPED_TYPES } = await import("./pointsEngine.js");
const { POINTS_FOR } = await import("./walletNotifications.js");

const at = (iso: string) => new Date(iso);
const USDT = (n: number) => BigInt(Math.round(n * 1e6));

test("levels: Bronze 15 = 20%, Silver 40 = 30%, Gold 100 = 40%; below 15 has no level", () => {
  assert.equal(rules.levelFor(14), null);
  assert.equal(rules.levelFor(15), "BRONZE");
  assert.equal(rules.levelFor(39), "BRONZE");
  assert.equal(rules.levelFor(40), "SILVER");
  assert.equal(rules.levelFor(100), "GOLD");
  assert.equal(rules.levelShareBps("BRONZE"), 2_000);
  assert.equal(rules.levelShareBps("SILVER"), 3_000);
  assert.equal(rules.levelShareBps("GOLD"), 4_000);
  assert.equal(rules.levelShareBps(null), 0);
  assert.ok(rules.LEVELS.every((l) => l.shareBps <= rules.POT_SHARE_BPS), "no level ever earns more than the pot receives");
});

test("one missed month is a warning at Bronze; two in a row end the place", () => {
  assert.deepEqual(rules.evaluateMonth(20, 0), { level: "BRONZE", missedMonths: 0, dropped: false });
  assert.deepEqual(rules.evaluateMonth(45, 1), { level: "SILVER", missedMonths: 0, dropped: false });
  assert.deepEqual(rules.evaluateMonth(3, 0), { level: "BRONZE", missedMonths: 1, dropped: false });
  assert.deepEqual(rules.evaluateMonth(14, 1), { level: "BRONZE", missedMonths: 2, dropped: true });
});

test("a real user needs 3 predictions on 3 different Lagos days, after being referred", () => {
  const referred = at("2026-12-01T10:00:00Z");
  assert.equal(rules.realUserAt([at("2026-12-01T11:00:00Z"), at("2026-12-01T12:00:00Z"), at("2026-12-01T13:00:00Z")], referred), null, "same day");
  assert.equal(rules.realUserAt([at("2026-12-01T11:00:00Z"), at("2026-12-02T12:00:00Z")], referred), null, "only two");
  assert.equal(rules.realUserAt([at("2026-11-30T11:00:00Z"), at("2026-12-02T12:00:00Z"), at("2026-12-03T12:00:00Z")], referred), null, "one before the referral");
  assert.deepEqual(
    rules.realUserAt([at("2026-12-03T09:00:00Z"), at("2026-12-01T11:00:00Z"), at("2026-12-02T12:00:00Z"), at("2026-12-02T13:00:00Z")], referred),
    at("2026-12-03T09:00:00Z"),
  );
  // 23:30 UTC on the 1st is already the 2nd in Lagos.
  assert.deepEqual(rules.realUserAt([at("2026-12-01T11:00:00Z"), at("2026-12-01T23:30:00Z"), at("2026-12-03T10:00:00Z")], referred), at("2026-12-03T10:00:00Z"));
  assert.equal(rules.realUserAt([at("2026-12-01T11:00:00Z"), at("2026-12-01T22:30:00Z"), at("2026-12-02T10:00:00Z")], referred), null);
});

test("10th prediction, 14-day hold and the referrals list states", () => {
  const stakes = Array.from({ length: 10 }, (_, i) => at(`2026-12-${String(i + 2).padStart(2, "0")}T10:00:00Z`));
  assert.deepEqual(rules.tenthPredictionAt(stakes, at("2026-12-01T00:00:00Z")), at("2026-12-11T10:00:00Z"));
  assert.equal(rules.tenthPredictionAt(stakes.slice(0, 9), at("2026-12-01T00:00:00Z")), null);
  const real = at("2026-12-01T00:00:00Z");
  assert.equal(rules.pointsReleased(real, at("2026-12-14T23:59:00Z").getTime()), false);
  assert.equal(rules.pointsReleased(real, at("2026-12-15T00:00:00Z").getTime()), true);
  assert.equal(rules.pointsReleased(null, Date.now()), false);
  const now = at("2026-12-20T00:00:00Z").getTime();
  assert.equal(rules.referralState({ flagged: true, realAt: real, lastStakeAt: real, now }), "flagged");
  assert.equal(rules.referralState({ flagged: false, realAt: null, lastStakeAt: real, now }), "waiting");
  assert.equal(rules.referralState({ flagged: false, realAt: real, lastStakeAt: at("2026-12-12T00:00:00Z"), now }), "quiet");
  assert.equal(rules.referralState({ flagged: false, realAt: real, lastStakeAt: at("2026-12-18T00:00:00Z"), now }), "active");
});

test("weeks start Monday 00:00 Lagos time and months follow Lagos time", () => {
  // Monday 21 Dec 2026, 00:30 Lagos = Sunday 20 Dec 23:30 UTC.
  assert.equal(rules.weekStart(at("2026-12-20T23:30:00Z")).toISOString(), "2026-12-20T23:00:00.000Z");
  assert.equal(rules.weekStart(at("2026-12-20T22:30:00Z")).toISOString(), "2026-12-13T23:00:00.000Z");
  assert.equal(rules.weekStart(at("2026-12-24T12:00:00Z")).toISOString(), "2026-12-20T23:00:00.000Z");
  assert.equal(rules.weekIdOf(at("2026-12-20T23:00:00Z")), 1_797_807_600n);
  assert.equal(rules.lagosMonth(at("2026-11-30T23:30:00Z")), "2026-12");
  assert.equal(rules.previousMonth("2027-01"), "2026-12");
  assert.equal(rules.monthStart("2026-12").toISOString(), "2026-11-30T23:00:00.000Z");
});

test("shares: ambassador level share, else affiliate 10% for 6 months from mainnet launch, never both", () => {
  const realAt = at("2026-12-05T00:00:00Z");
  const launch = at("2027-01-10T00:00:00Z");
  const base = { realAt, flagged: false, affiliateLaunchAt: launch };
  assert.equal(rules.shareForStake({ ...base, stakeAt: at("2026-12-04T00:00:00Z"), ambassadorLevel: "GOLD" }), null, "before real");
  assert.deepEqual(rules.shareForStake({ ...base, stakeAt: at("2026-12-06T00:00:00Z"), ambassadorLevel: "GOLD" }), { bps: 4_000, role: "AMBASSADOR" });
  assert.equal(rules.shareForStake({ ...base, stakeAt: at("2026-12-06T00:00:00Z"), ambassadorLevel: null }), null, "affiliate before launch");
  assert.deepEqual(rules.shareForStake({ ...base, stakeAt: at("2027-01-11T00:00:00Z"), ambassadorLevel: null }), { bps: 1_000, role: "AFFILIATE" });
  assert.equal(rules.shareForStake({ ...base, stakeAt: at("2027-07-10T00:00:00Z"), ambassadorLevel: null }), null, "after 6 months");
  assert.equal(rules.shareForStake({ ...base, stakeAt: at("2027-01-11T00:00:00Z"), ambassadorLevel: null, flagged: true }), null);
  assert.equal(rules.shareForStake({ ...base, stakeAt: at("2027-01-11T00:00:00Z"), ambassadorLevel: null, affiliateLaunchAt: null }), null);
});

test("fees: 2% rounded up like the contract; the pot gets 40% of each release", () => {
  assert.equal(rules.tradingFeeOf(USDT(100), 200), USDT(2));
  assert.equal(rules.tradingFeeOf(1n, 200), 1n);
  assert.equal(rules.potShareOf(USDT(10)), USDT(4));
  assert.equal(rules.shareOf(USDT(2), 2_000), USDT(0.4));
});

test("week earnings: only real, unflagged referrals' stakes in released markets, never above the pot's share", () => {
  const amb = "0x" + "a".repeat(40);
  const aff = "0x" + "b".repeat(40);
  const r1 = "0x" + "1".repeat(40);
  const r2 = "0x" + "2".repeat(40);
  const r3 = "0x" + "3".repeat(40);
  const stranger = "0x" + "4".repeat(40);
  const realAt = at("2027-01-01T00:00:00Z");
  const stakeAt = at("2027-02-01T12:00:00Z");
  const result = computeWeekEarnings({
    releases: [{
      marketId: "1", released: USDT(20), stakes: [
        { wallet: r1, gross: USDT(300).toString(), fee: USDT(6).toString(), at: stakeAt },
        { wallet: r2, gross: USDT(200).toString(), fee: null, at: stakeAt },
        { wallet: r3, gross: USDT(100).toString(), fee: USDT(2).toString(), at: stakeAt },
        { wallet: stranger, gross: USDT(400).toString(), fee: USDT(8).toString(), at: stakeAt },
      ],
    }],
    referrals: new Map([
      [r1, { referrer: amb, realAt, flagged: false }],
      [r2, { referrer: aff, realAt, flagged: false }],
      [r3, { referrer: amb, realAt, flagged: true }],
    ]),
    levelAt: (wallet) => (wallet === amb ? "SILVER" : null),
    excludedReferrers: new Set(),
    affiliateLaunchAt: at("2027-01-15T00:00:00Z"),
    defaultFeeBps: 200,
  });
  assert.equal(result.potInflow, USDT(8));
  assert.equal(result.earners.get(amb)?.amount, USDT(1.8), "30% of 6");
  assert.equal(result.earners.get(amb)?.byReferral.get(r1), USDT(1.8));
  assert.equal(result.earners.get(aff)?.amount, USDT(0.4), "10% of 4");
  assert.equal(result.earners.has(stranger), false);
  const total = [...result.earners.values()].reduce((sum, e) => sum + e.amount, 0n);
  assert.ok(total <= result.potInflow);
});

test("Merkle proofs match the pot's leaf format and verify for every earner", () => {
  const weekId = 1_797_807_600n;
  const entries = [1, 2, 3, 4, 5].map((n) => ({ wallet: `0x${String(n).repeat(40)}`, amount: BigInt(n) * 1_000n }));
  const tree = rules.buildRewardTree(weekId, entries);
  entries.forEach((entry, i) => {
    assert.ok(rules.verifyRewardProof(tree.root, rules.rewardLeaf(weekId, entry.wallet, entry.amount), tree.proofs[i]));
    assert.equal(rules.verifyRewardProof(tree.root, rules.rewardLeaf(weekId, entry.wallet, entry.amount + 1n), tree.proofs[i]), false);
  });
  assert.throws(() => rules.buildRewardTree(weekId, []), /at least one/);
});

test("applications: every required answer, both confirmations, a real email", () => {
  const good = {
    fullName: "Ada", email: "ada@example.com", telegram: "@ada", x: "@ada", country: "Nigeria", usedFor: "1 to 3 months",
    platforms: ["X", "Telegram", "Nope"], reach: "500 to 2,000", bestPosts: "https://x.com/ada/1", focus: "Both",
    why: "I love it", firstUsers: "My group", adult: true, rules: true,
  };
  const ok = rules.cleanApplication(good);
  assert.ok("answers" in ok);
  if ("answers" in ok) assert.deepEqual(ok.answers.platforms, ["X", "Telegram"]);
  assert.match((rules.cleanApplication({ ...good, rules: false }) as { error: string }).error, /confirm/);
  assert.match((rules.cleanApplication({ ...good, email: "nope" }) as { error: string }).error, /email/);
  assert.match((rules.cleanApplication({ ...good, focus: "Other" }) as { error: string }).error, /rather/);
  assert.ok("answers" in rules.cleanApplication({ ...good, other: "" }), "optional answer may be empty");
});

test("content links must be https", () => {
  assert.deepEqual(rules.cleanContentSubmission("https://x.com/a/1", "  my  thread "), { url: "https://x.com/a/1", note: "my thread" });
  assert.ok("error" in rules.cleanContentSubmission("http://x.com/a", ""));
  assert.ok("error" in rules.cleanContentSubmission("javascript:alert(1)", ""));
});

test("new point kinds are known, capped and named", () => {
  for (const type of ["REFERRAL_REAL", "REFERRAL_TENTH", "JOIN_BONUS"]) {
    assert.ok((ALL_POINT_EVENT_TYPES as readonly string[]).includes(type));
    assert.ok((CAPPED_TYPES as readonly string[]).includes(type), `${type} counts toward the 500 a day`);
    assert.ok(POINTS_FOR[type]);
  }
  assert.ok((ALL_POINT_EVENT_TYPES as readonly string[]).includes("CONTENT_APPROVED"));
});
