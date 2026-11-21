import test from "node:test";
import assert from "node:assert/strict";
import {
  DISPUTE_TIMEOUT_MS, EVIDENCE_MANUAL_AFTER_MS, EVIDENCE_RETRY_MS, buildVerifyEvidence, canDispute, challengeWindowOver,
  disputeTimedOut, evidenceAttemptDue, evidenceNeedsManualReview, invalidDecision, isVerifyOutcome, numericEvidenceValue, remindersDue, tallyVotes,
  VOTING_DEADLINE_MS, voteDeadlocked, voteEvidenceHash, votingDeadlinePassed,
} from "./verifyResolution.js";
import { evidenceFingerprint } from "./evidenceFingerprint.js";

const A = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "0xcccccccccccccccccccccccccccccccccccccccc";
const D = "0xdddddddddddddddddddddddddddddddddddddddd";
const E = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const HASH = `0x${"ab".repeat(32)}`;
const reading = {
  provider: "CoinGecko", sourceUrl: "https://api.coingecko.com/x", retrievedAt: "2026-12-31T00:31:00Z",
  metric: "price_usd", normalizedValue: "101234.5", contentHash: "C".repeat(64),
};

test("outcomes and provider numbers", () => {
  assert.equal(isVerifyOutcome("INVALID"), true);
  assert.equal(isVerifyOutcome("yes"), false);
  assert.equal(numericEvidenceValue("12.5"), 12.5);
  assert.equal(numericEvidenceValue({ value: 3 }), 3);
  assert.equal(numericEvidenceValue(null), null);
  assert.equal(numericEvidenceValue("n/a"), null);
  assert.equal(numericEvidenceValue(true), null);
});

test("evidence applies the rule and uses the same fingerprint as markets", () => {
  const evidence = buildVerifyEvidence(reading, { comparison: "AT_LEAST", targetValue: 100000 });
  assert.ok(evidence);
  assert.equal(evidence.proposedOutcome, "YES");
  assert.equal(evidence.observedValue, 101234.5);
  assert.equal(evidence.provider, "coingecko");
  assert.equal(evidence.evidenceHash, evidenceFingerprint({
    provider: reading.provider, sourceUrl: reading.sourceUrl, retrievedAt: reading.retrievedAt, metric: reading.metric,
    observedValue: 101234.5, comparison: "AT_LEAST", targetValue: 100000, proposedOutcome: "YES", contentHash: reading.contentHash,
  }));
  assert.ok(evidence.payload.includes("asset-oracle-evidence-v1"));
  assert.equal(buildVerifyEvidence(reading, { comparison: "BELOW", targetValue: 100000 })?.proposedOutcome, "NO");
  assert.equal(buildVerifyEvidence({ ...reading, normalizedValue: null }, { comparison: "AT_LEAST", targetValue: 1 }), null);
});

test("three matching validators of five decide; two do not", () => {
  const recommended = { outcome: "YES", evidenceHash: HASH };
  assert.equal(tallyVotes([{ validator: A, outcome: "YES", sourceUrl: "https://a" }], recommended), null);
  assert.equal(tallyVotes([
    { validator: A, outcome: "YES", sourceUrl: "https://a" },
    { validator: B, outcome: "YES", sourceUrl: "https://b" },
  ], recommended), null, "2 of 5 is not enough");
  const decision = tallyVotes([
    { validator: A, outcome: "YES", sourceUrl: "https://a" },
    { validator: B, outcome: "NO", sourceUrl: "https://b" },
    { validator: C, outcome: "YES", sourceUrl: "https://c" },
    { validator: D, outcome: "YES", sourceUrl: "https://d" },
  ], recommended);
  assert.ok(decision);
  assert.equal(decision.outcome, "YES");
  assert.deepEqual(decision.deciders, [A.toLowerCase(), C, D]);
  assert.equal(decision.evidenceHash, HASH);
});

test("a validator counts once, however often it appears", () => {
  assert.equal(tallyVotes([
    { validator: A, outcome: "NO", sourceUrl: "https://a" },
    { validator: A.toLowerCase(), outcome: "NO", sourceUrl: "https://a2" },
    { validator: B, outcome: "NO", sourceUrl: "https://b" },
  ], null), null);
});

test("a result decided against the recommendation commits to the deciders' sources", () => {
  const votes = [
    { validator: A, outcome: "NO" as const, sourceUrl: "https://a" },
    { validator: B, outcome: "NO" as const, sourceUrl: "https://b" },
    { validator: C, outcome: "NO" as const, sourceUrl: "https://c" },
  ];
  const decision = tallyVotes(votes, { outcome: "YES", evidenceHash: HASH });
  assert.ok(decision);
  assert.equal(decision.outcome, "NO");
  assert.notEqual(decision.evidenceHash, HASH);
  assert.match(decision.evidenceHash, /^0x[0-9a-f]{64}$/);
  assert.equal(decision.evidenceHash, tallyVotes([...votes].reverse(), null)?.evidenceHash, "order of votes does not matter");
});

test("each vote stores the recommendation hash when it agrees, else its own source hash", () => {
  const recommended = { outcome: "YES", evidenceHash: HASH };
  assert.equal(voteEvidenceHash({ validator: A, outcome: "YES", sourceUrl: "https://a" }, recommended), HASH);
  const own = voteEvidenceHash({ validator: A, outcome: "NO", sourceUrl: "https://a" }, recommended);
  assert.notEqual(own, HASH);
  assert.equal(own, voteEvidenceHash({ validator: A.toLowerCase(), outcome: "NO", sourceUrl: " https://a " }, null));
});

test("challenge window, disputes and timeouts", () => {
  const proposedAt = "2026-12-01T00:00:00Z";
  const t = Date.parse(proposedAt);
  assert.equal(challengeWindowOver(proposedAt, 3_600, t + 3_599_000), false);
  assert.equal(challengeWindowOver(proposedAt, 3_600, t + 3_600_000), true);

  assert.deepEqual(canDispute({ status: "PROPOSED", proposedAt, windowSeconds: 3_600, alreadyDisputed: false, now: t + 60_000 }), { ok: true });
  const late = canDispute({ status: "PROPOSED", proposedAt, windowSeconds: 3_600, alreadyDisputed: false, now: t + 3_600_000 });
  assert.equal(!late.ok && late.code, "WINDOW_CLOSED");
  const twice = canDispute({ status: "PROPOSED", proposedAt, windowSeconds: 3_600, alreadyDisputed: true, now: t });
  assert.equal(!twice.ok && twice.code, "ALREADY_DISPUTED");
  const voting = canDispute({ status: "VOTING", proposedAt: null, windowSeconds: 3_600, alreadyDisputed: false, now: t });
  assert.equal(!voting.ok && voting.code, "NOT_DISPUTABLE");

  assert.equal(disputeTimedOut(proposedAt, t + DISPUTE_TIMEOUT_MS - 1), false);
  assert.equal(disputeTimedOut(proposedAt, t + DISPUTE_TIMEOUT_MS), true);
});

test("evidence retries and the hand-off to manual review", () => {
  const t = Date.parse("2026-12-01T00:00:00Z");
  assert.equal(evidenceAttemptDue(null, t), true);
  assert.equal(evidenceAttemptDue(new Date(t - EVIDENCE_RETRY_MS + 1), t), false);
  assert.equal(evidenceAttemptDue(new Date(t - EVIDENCE_RETRY_MS), t), true);
  assert.equal(evidenceNeedsManualReview(new Date(t - EVIDENCE_MANUAL_AFTER_MS + 1), t), false);
  assert.equal(evidenceNeedsManualReview(new Date(t - EVIDENCE_MANUAL_AFTER_MS), t), true);
});

test("a split that no answer can bring to 3 of 5 is decided at once as INVALID; one that still can is not", () => {
  const all = [
    { validator: A, outcome: "YES" as const, sourceUrl: "https://a" },
    { validator: B, outcome: "YES" as const, sourceUrl: "https://b" },
    { validator: C, outcome: "NO" as const, sourceUrl: "https://c" },
    { validator: D, outcome: "NO" as const, sourceUrl: "https://d" },
    { validator: E, outcome: "INVALID" as const, sourceUrl: "https://e" },
  ];
  assert.equal(voteDeadlocked(all), true, "2 YES, 2 NO, 1 INVALID: nobody left to vote");
  assert.equal(voteDeadlocked(all.slice(0, 4)), false, "the fifth validator can still make 3");
  assert.equal(voteDeadlocked(all.slice(0, 3)), false);
  assert.equal(voteDeadlocked([]), false);
  assert.equal(voteDeadlocked([...all.slice(0, 4), { validator: A, outcome: "INVALID" as const, sourceUrl: "https://a2" }]), false, "a validator counts once");
  const threeWay = [all[0], all[2], all[4]];
  assert.equal(voteDeadlocked(threeWay), false, "YES, NO, INVALID with two to come: YES or NO can still reach 3");
  const decision = invalidDecision("vr_x", all, "split");
  assert.equal(decision.outcome, "INVALID");
  assert.deepEqual(decision.deciders, []);
  assert.equal(decision.evidenceHash, invalidDecision("vr_x", [...all].reverse(), "split").evidenceHash, "order of votes does not matter");
  assert.notEqual(decision.evidenceHash, invalidDecision("vr_x", all, "deadline").evidenceHash);
});

test("first-round deadline is 48 hours, with reminders at 24 and 40", () => {
  const opened = "2026-12-01T00:00:00Z";
  const t = Date.parse(opened);
  assert.equal(VOTING_DEADLINE_MS, 48 * 3_600_000);
  assert.equal(votingDeadlinePassed(opened, t + 48 * 3_600_000 - 1), false);
  assert.equal(votingDeadlinePassed(opened, t + 48 * 3_600_000), true);
  assert.equal(remindersDue(opened, t + 23 * 3_600_000), 0);
  assert.equal(remindersDue(opened, t + 24 * 3_600_000), 1);
  assert.equal(remindersDue(opened, t + 40 * 3_600_000), 2);
});
