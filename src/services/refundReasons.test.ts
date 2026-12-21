import { test } from "node:test";
import assert from "node:assert/strict";
import { refundReason, REFUND_REASON_TEXT } from "./refundReasons.js";

const market = (over: Partial<Parameters<typeof refundReason>[0]>) =>
  ({ status: 4, outcome: 0, totalYes: 10n, totalNo: 10n, minimumPerSide: 1n, questionId: 0n, ...over });

test("a market voided at close (no Verify question) was refunded for not having both sides", () => {
  assert.equal(refundReason(market({ totalNo: 0n })), "one_sided");
  assert.equal(refundReason(market({ totalYes: 0n, totalNo: 0n })), "one_sided");
  // A side under the minimum is voided the same way, even with stakes on both sides.
  assert.equal(refundReason(market({ totalYes: 10n, totalNo: 3n, minimumPerSide: 5n })), "one_sided");
});

test("a refundable market with a Verify question timed out after 30 days without a final result", () => {
  assert.equal(refundReason(market({ questionId: 12n })), "timed_out");
});

test("a market settled INVALID was refunded because the validators couldn't confirm YES or NO", () => {
  assert.equal(refundReason(market({ status: 3, outcome: 3 })), "invalid");
  assert.equal(refundReason(market({ status: 3, outcome: 1 })), null);
  assert.equal(refundReason(market({ status: 3, outcome: 2 })), null);
});

test("a cancelled market says it was cancelled", () => {
  assert.equal(refundReason(market({ status: 5 })), "cancelled");
});

test("markets that are not refunded have no reason", () => {
  for (const status of [0, 1, 2, 6]) assert.equal(refundReason(market({ status })), null);
});

test("without the Verify question id (older managers), the stakes decide", () => {
  assert.equal(refundReason(market({ questionId: null, totalNo: 0n })), "one_sided");
  assert.equal(refundReason(market({ questionId: null, minimumPerSide: null, totalNo: 0n })), "one_sided");
  assert.equal(refundReason(market({ questionId: null, totalNo: 2n, minimumPerSide: 5n })), "one_sided");
  assert.equal(refundReason(market({ questionId: null, minimumPerSide: null })), "timed_out");
});

test("every reason has one short plain sentence", () => {
  for (const text of Object.values(REFUND_REASON_TEXT)) {
    assert.ok(text.length > 0 && text.length <= 100, text);
    assert.match(text, /\.$/);
  }
});
