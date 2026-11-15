import { strict as assert } from "node:assert";
import test, { before } from "node:test";

let planExpiry: typeof import("./proposalChangeExpiry.js").planExpiry;
let buildClosedNote: typeof import("./proposalChangeExpiry.js").buildClosedNote;

before(async () => {
  // The module imports the database pool, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ planExpiry, buildClosedNote } = await import("./proposalChangeExpiry.js"));
});

test("a proposal with no paid submission is simply closed", () => {
  assert.equal(planExpiry({ hasPaidSubmission: false, escrowConfigured: false }), "CLOSE_FREE");
});

test("a paid proposal is refunded when the fee is still pending and automation may refund", () => {
  assert.equal(planExpiry({
    hasPaidSubmission: true, paidStatus: "PAID_PENDING_REVIEW", escrowConfigured: true,
    onchainDecision: 1, automationIsReviewer: true,
  }), "REFUND");
});

test("a paid proposal is left for a human when automation lacks the reviewer role", () => {
  assert.equal(planExpiry({
    hasPaidSubmission: true, paidStatus: "PAID_PENDING_REVIEW", escrowConfigured: true,
    onchainDecision: 1, automationIsReviewer: false,
  }), "SKIP_NO_ROLE");
});

test("a paid proposal is left for a human when the escrow address is not configured", () => {
  assert.equal(planExpiry({ hasPaidSubmission: true, paidStatus: "PAID_PENDING_REVIEW", escrowConfigured: false }), "SKIP_NO_ESCROW");
});

test("a refund that already happened on-chain is recorded, not sent twice", () => {
  assert.equal(planExpiry({
    hasPaidSubmission: true, paidStatus: "PAID_PENDING_REVIEW", escrowConfigured: true, onchainDecision: 3,
  }), "RECORD_EXISTING_REFUND");
});

test("unexpected states are never refunded automatically", () => {
  // Fee already released to the Treasury on-chain.
  assert.equal(planExpiry({ hasPaidSubmission: true, paidStatus: "PAID_PENDING_REVIEW", escrowConfigured: true, onchainDecision: 2 }), "SKIP_STATE");
  // No escrow record at all.
  assert.equal(planExpiry({ hasPaidSubmission: true, paidStatus: "PAID_PENDING_REVIEW", escrowConfigured: true, onchainDecision: 0 }), "SKIP_STATE");
  // Payment was never confirmed.
  assert.equal(planExpiry({ hasPaidSubmission: true, paidStatus: "AWAITING_PAYMENT", escrowConfigured: true }), "SKIP_STATE");
});

test("the closing note keeps the reviewer's reason and says whether a fee was refunded", () => {
  const paid = buildClosedNote("Please add the source of the score.", true);
  assert.match(paid, /^Please add the source of the score\./);
  assert.match(paid, /Closed automatically/);
  assert.match(paid, /Your fee has been refunded\./);
  const free = buildClosedNote(null, false);
  assert.match(free, /^Closed automatically/);
  assert.doesNotMatch(free, /refunded/);
});
