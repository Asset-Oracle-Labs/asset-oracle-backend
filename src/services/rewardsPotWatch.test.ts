import { strict as assert } from "node:assert";
import test from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { CANCEL_WINDOW_SECONDS, inCancelWindow, recentWeekIds, weekProblems } = await import("./rewardsPotWatch.js");
const { buildRewardTree } = await import("./rewardsRules.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

const WEEK = 1_766_358_000n;
const earners = [
  { wallet: "0x1111111111111111111111111111111111111111", amount: 5_000_000n },
  { wallet: "0x2222222222222222222222222222222222222222", amount: 3_000_000n },
];
const tree = buildRewardTree(WEEK, earners);
const good = { root: tree.root, total: 8_000_000n };

test("rewards pot watch: a week posted as the database has it passes", () => {
  assert.deepEqual(weekProblems({
    onChain: { ...good, postedAt: 1_000, cancelled: false }, stored: { ...good, status: "POSTED" }, rebuilt: good,
  }), []);
});

test("rewards pot watch: a fake root, a bigger total or an unknown week fails", () => {
  const fake = buildRewardTree(WEEK, [{ wallet: "0x3333333333333333333333333333333333333333", amount: 8_000_000n }]).root;
  assert.match(weekProblems({ onChain: { root: fake, total: 8_000_000n, postedAt: 1, cancelled: false }, stored: { ...good, status: "POSTED" }, rebuilt: good }).join(" "), /root differs/);
  assert.match(weekProblems({ onChain: { ...good, total: 9_000_000n, postedAt: 1, cancelled: false }, stored: { ...good, status: "POSTED" }, rebuilt: good }).join(" "), /total differs/);
  assert.deepEqual(weekProblems({ onChain: { ...good, postedAt: 1, cancelled: false }, stored: null, rebuilt: null }), ["the database has no such week"]);
  // The stored root itself was changed, but the earners rebuild to something else.
  assert.match(weekProblems({ onChain: { root: fake, total: 8_000_000n, postedAt: 1, cancelled: false }, stored: { root: fake, total: 8_000_000n, status: "POSTED" }, rebuilt: good }).join(" "), /rebuilt from the earners/);
});

test("rewards pot watch: only weeks still inside their 24-hour cancel window are checked", () => {
  const week = { ...good, postedAt: 10_000, cancelled: false };
  assert.equal(inCancelWindow(week, 10_000 + CANCEL_WINDOW_SECONDS - 1), true);
  assert.equal(inCancelWindow(week, 10_000 + CANCEL_WINDOW_SECONDS), false);
  assert.equal(inCancelWindow({ ...week, cancelled: true }, 10_001), false);
  assert.equal(inCancelWindow({ ...week, postedAt: 0 }, 10_001), false);
});

test("rewards pot watch: the last eight week ids, newest first, a week apart", () => {
  const ids = recentWeekIds(Date.parse("2026-12-23T12:00:00Z"));
  assert.equal(ids.length, 8);
  assert.equal(ids[0] - ids[1], 7n * 86_400n);
  // Monday 21 Dec 2026, 00:00 Lagos time, is 20 Dec 23:00 UTC.
  assert.equal(new Date(Number(ids[0]) * 1000).toISOString(), "2026-12-20T23:00:00.000Z");
});
