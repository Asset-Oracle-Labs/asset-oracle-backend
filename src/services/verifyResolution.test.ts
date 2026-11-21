import test from "node:test";
import assert from "node:assert/strict";
import {
  DISPUTE_TIMEOUT_MS, EVIDENCE_MANUAL_AFTER_MS, EVIDENCE_RETRY_MS, buildVerifyEvidence, canDispute, challengeWindowOver,
  disputeTimedOut, evidenceAttemptDue, evidenceNeedsManualReview, isVerifyOutcome, numericEvidenceValue, tallyVotes, voteEvidenceHash,
} from "./verifyResolution.js";
import { evidenceFingerprint } from "./evidenceFingerprint.js";

const A = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "0xcccccccccccccccccccccccccccccccccccccccc";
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

test("two matching validators decide; one vote or a split does not", () => {
  const recommended = { outcome: "YES", evidenceHash: HASH };
  assert.equal(tallyVotes([{ validator: A, outcome: "YES", sourceUrl: "https://a" }], recommended), null);
  assert.equal(tallyVotes([
    { validator: A, outcome: "YES", sourceUrl: "https://a" },
    { validator: B, outcome: "NO", sourceUrl: "https://b" },
  ], recommended), null);
  const decision = tallyVotes([
    { validator: A, outcome: "YES", sourceUrl: "https://a" },
    { validator: B, outcome: "NO", sourceUrl: "https://b" },
    { validator: C, outcome: "YES", sourceUrl: "https://c" },
  ], recommended);
  assert.ok(decision);
  assert.equal(decision.outcome, "YES");
  assert.deepEqual(decision.deciders, [A.toLowerCase(), C]);
  assert.equal(decision.evidenceHash, HASH);
});

test("a validator counts once, however often it appears", () => {
  assert.equal(tallyVotes([
    { validator: A, outcome: "NO", sourceUrl: "https://a" },
    { validator: A.toLowerCase(), outcome: "NO", sourceUrl: "https://a2" },
  ], null), null);
});

test("a result decided against the recommendation commits to the deciders' sources", () => {
  const votes = [
    { validator: A, outcome: "NO" as const, sourceUrl: "https://a" },
    { validator: B, outcome: "NO" as const, sourceUrl: "https://b" },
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
