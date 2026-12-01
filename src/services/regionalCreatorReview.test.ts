import assert from "node:assert/strict";
import test from "node:test";
import {
  checkRegionalBasics,
  maxPendingPerWallet,
  minLeadMinutes,
  regionalAutoApprovalEnabled,
  runRegionalCreatorReview,
  type RegionalReviewDeps,
  type ReviewableProposal,
} from "./regionalCreatorReview.js";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const CREATOR = "0x1111111111111111111111111111111111111111";
const hoursFromNow = (h: number) => new Date(NOW + h * 3_600_000).toISOString();

function proposal(overrides: Partial<ReviewableProposal> = {}): ReviewableProposal {
  return { id: "p1", walletAddress: CREATOR, question: "Will USD/NGN close above 1,500 on 5 December 2026?", category: "Regional", closesAt: hoursFromNow(24), ...overrides };
}

function deps(list: ReviewableProposal[], overrides: Partial<RegionalReviewDeps> = {}) {
  const calls = { passed: [] as string[], rejected: [] as Array<[string, string]>, notified: [] as string[] };
  const d: RegionalReviewDeps = {
    listPending: async () => list,
    validate: () => null,
    isCreator: (wallet) => wallet === CREATOR,
    isDuplicate: async () => false,
    pass: async (id) => { calls.passed.push(id); return { id }; },
    reject: async (id, note) => { calls.rejected.push([id, note]); return { id }; },
    notifyOwner: async (key) => { calls.notified.push(key); },
    now: NOW,
    minLeadMinutes: 120,
    ...overrides,
  };
  return { d, calls };
}

test("a valid proposal passes the check and goes to the owner (the bot never approves)", async () => {
  const { d, calls } = deps([proposal()]);
  assert.deepEqual(await runRegionalCreatorReview(d), { passed: 1, rejected: 0, skipped: 0 });
  assert.deepEqual(calls.passed, ["p1"]);
  assert.equal(calls.rejected.length, 0);
  assert.deepEqual(calls.notified, ["regional-check:p1"]);
  assert.equal("approve" in d, false);
});

test("rejects a proposal outside the Regional category", async () => {
  const { d, calls } = deps([proposal({ category: "Sports" })]);
  assert.equal((await runRegionalCreatorReview(d)).rejected, 1);
  assert.match(calls.rejected[0][1], /only propose Regional markets/);
  assert.equal(calls.passed.length, 0);
});

test("rejects when the wallet was removed from the creator list", async () => {
  const { d, calls } = deps([proposal({ walletAddress: "0x2222222222222222222222222222222222222222" })]);
  await runRegionalCreatorReview(d);
  assert.match(calls.rejected[0][1], /no longer a Regional creator/);
});

test("rejects a market that closes too soon to publish", async () => {
  const { d, calls } = deps([proposal({ closesAt: hoursFromNow(1) })]);
  await runRegionalCreatorReview(d);
  assert.match(calls.rejected[0][1], /at least 2 hours/);
});

test("rejects a proposal that fails the current market rules, with the rule's reason", async () => {
  const { d, calls } = deps([proposal()], { validate: () => "Provider query requires: base, quote." });
  await runRegionalCreatorReview(d);
  assert.match(calls.rejected[0][1], /base, quote/);
});

test("rejects a duplicate question", async () => {
  const { d, calls } = deps([proposal()], { isDuplicate: async () => true });
  await runRegionalCreatorReview(d);
  assert.match(calls.rejected[0][1], /already waiting or live/);
});

test("skips without alerting when the owner decided first", async () => {
  const { d, calls } = deps([proposal(), proposal({ id: "p2", category: "Sports" })], {
    pass: async () => undefined,
    reject: async () => undefined,
  });
  assert.deepEqual(await runRegionalCreatorReview(d), { passed: 0, rejected: 0, skipped: 2 });
  assert.equal(calls.notified.length, 0);
});

test("basics check and settings", () => {
  assert.equal(checkRegionalBasics({ category: "Regional", closesAt: hoursFromNow(3) }, NOW, 120).ok, true);
  assert.equal(checkRegionalBasics({ category: "Regional", closesAt: "not a date" }, NOW).ok, false);
  assert.equal(regionalAutoApprovalEnabled({}), true);
  assert.equal(regionalAutoApprovalEnabled({ REGIONAL_CREATOR_AUTO_APPROVE_ENABLED: "false" }), false);
  assert.equal(minLeadMinutes({ REGIONAL_CREATOR_MIN_LEAD_MINUTES: "90" }), 90);
  assert.equal(minLeadMinutes({ REGIONAL_CREATOR_MIN_LEAD_MINUTES: "-1" }), 120);
  assert.equal(maxPendingPerWallet({}), 10);
});
