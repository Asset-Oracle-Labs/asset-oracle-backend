import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import {
  canProcessPayoutBatch,
  getPayoutBatchSize,
  isDisputeRefundDue,
  isMarketClosable,
  isMarketFinalizable,
  isUnresolvedRefundDue,
  normalizePayoutStartIndex,
  isProposalExpiredForNewPublication,
} from "./marketLifecyclePolicy.js";

const hour = 3600n;
const threeHours = 3n * hour;
const sevenDays = 7n * 24n * hour;

describe("market lifecycle eligibility policy", () => {
  it("closes only OPEN markets at or after the close deadline", () => {
    assert.equal(isMarketClosable(0, 100n, 99n), false);
    assert.equal(isMarketClosable(0, 100n, 100n), true);
    assert.equal(isMarketClosable(1, 100n, 200n), false);
  });

  it("allows unresolved refunds only after close time plus challenge period", () => {
    assert.equal(isUnresolvedRefundDue(1, 100n, hour, 3699n), false);
    assert.equal(isUnresolvedRefundDue(1, 100n, hour, 3700n), true);
    assert.equal(isUnresolvedRefundDue(2, 100n, hour, 5000n), false);
  });

  it("gives validators the full 3-hour window before unresolved refunds", () => {
    assert.equal(isUnresolvedRefundDue(1, 100n, threeHours, 100n + threeHours - 1n), false);
    assert.equal(isUnresolvedRefundDue(1, 100n, threeHours, 100n + threeHours), true);
    assert.equal(isUnresolvedRefundDue(1, 100n, threeHours, 100n + hour), false);
  });

  it("finalizes only validator-resolved markets after the full challenge period", () => {
    assert.equal(isMarketFinalizable(2, 100n, hour, 3699n), false);
    assert.equal(isMarketFinalizable(2, 100n, hour, 3700n), true);
    assert.equal(isMarketFinalizable(1, 100n, hour, 5000n), false);
  });

  it("finalizes only after the full 3-hour challenge period", () => {
    assert.equal(isMarketFinalizable(2, 100n, threeHours, 100n + threeHours - 1n), false);
    assert.equal(isMarketFinalizable(2, 100n, threeHours, 100n + threeHours), true);
  });

  it("refunds arbitration timeout only after seven days without leaving arbitration", () => {
    assert.equal(isDisputeRefundDue(6, 100n, sevenDays, 100n + sevenDays - 1n), false);
    assert.equal(isDisputeRefundDue(6, 100n, sevenDays, 100n + sevenDays), true);
    assert.equal(isDisputeRefundDue(2, 100n, sevenDays, 100n + sevenDays), false);
  });

  it("enforces settled status and the per-run payout batch cap", () => {
    assert.equal(canProcessPayoutBatch(3, 9, 10), true);
    assert.equal(canProcessPayoutBatch(3, 10, 10), false);
    assert.equal(canProcessPayoutBatch(2, 0, 10), false);
  });

  it("recovers safely from persisted payout cursors that are stale or out of range", () => {
    assert.equal(normalizePayoutStartIndex(120, 50), 50);
    assert.equal(normalizePayoutStartIndex(120, 120), 0);
    assert.equal(normalizePayoutStartIndex(120, -1), 0);
    assert.equal(normalizePayoutStartIndex(0, 0), 0);
  });

  it("bounds payout batches by remaining participants and the configured batch size", () => {
    assert.equal(getPayoutBatchSize(120, 50, 50), 50);
    assert.equal(getPayoutBatchSize(120, 100, 50), 20);
    assert.equal(getPayoutBatchSize(120, 120, 50), 0);
  });
});

test("expired proposals are blocked from new publication after reconciliation", () => {
  const now = Date.parse("2026-11-12T12:00:00.000Z");
  assert.equal(isProposalExpiredForNewPublication("2026-11-11T12:00:00.000Z", now), true);
  assert.equal(isProposalExpiredForNewPublication("2026-11-13T12:00:00.000Z", now), false);
  assert.equal(isProposalExpiredForNewPublication("invalid", now), true);
});

test("refund batches only for refundable or cancelled markets on contracts that support them", async () => {
  const { canProcessRefundBatch } = await import("./marketLifecyclePolicy.js");
  assert.equal(canProcessRefundBatch(4, true, 0, 3), true);
  assert.equal(canProcessRefundBatch(5, true, 2, 3), true);
  assert.equal(canProcessRefundBatch(4, false, 0, 3), false);
  assert.equal(canProcessRefundBatch(3, true, 0, 3), false);
  assert.equal(canProcessRefundBatch(4, true, 3, 3), false);
});

test("version 5: settle on Verify's result when ready, expire voting at 48 h, safety refund only at 30 days", async () => {
  const { v5ClosedMarketAction, isVerifyResultReady, VERIFY_STATUS } = await import("./marketLifecyclePolicy.js");
  const H = 3600n, D = 24n * H, t0 = 1_800_000_000n;
  const q = (over: Partial<{ status: number; askedAt: bigint; proposedAt: bigint; disputeFiledAt: bigint; challengePeriod: bigint }>) => ({
    status: VERIFY_STATUS.VOTING, askedAt: t0, proposedAt: 0n, disputeFiledAt: 0n, challengePeriod: 3n * H, ...over,
  });
  assert.equal(v5ClosedMarketAction(q({}), t0, t0 + H), "wait");
  assert.equal(v5ClosedMarketAction(q({}), t0, t0 + 48n * H), "expire-voting");
  assert.equal(v5ClosedMarketAction(q({ status: VERIFY_STATUS.PROPOSED, proposedAt: t0 }), t0, t0 + 3n * H - 1n), "wait");
  assert.equal(v5ClosedMarketAction(q({ status: VERIFY_STATUS.PROPOSED, proposedAt: t0 }), t0, t0 + 3n * H), "finalize");
  assert.equal(v5ClosedMarketAction(q({ status: VERIFY_STATUS.DISPUTED, disputeFiledAt: t0 }), t0, t0 + 7n * D - 1n), "wait");
  assert.equal(v5ClosedMarketAction(q({ status: VERIFY_STATUS.DISPUTED, disputeFiledAt: t0 }), t0, t0 + 7n * D), "finalize");
  assert.equal(v5ClosedMarketAction(q({ status: VERIFY_STATUS.FINAL }), t0, t0), "finalize");
  // A result ready to be final always wins over the safety refund.
  assert.equal(v5ClosedMarketAction(q({ status: VERIFY_STATUS.PROPOSED, proposedAt: t0 }), t0, t0 + 31n * D), "finalize");
  assert.equal(v5ClosedMarketAction(null, t0, t0 + 30n * D), "safety-refund");
  assert.equal(v5ClosedMarketAction(q({}), t0, t0 + 30n * D), "safety-refund");
  assert.equal(v5ClosedMarketAction(q({}), t0, t0 + 29n * D), "expire-voting");
  assert.equal(v5ClosedMarketAction(null, t0, t0 + 29n * D), "wait");
  assert.equal(isVerifyResultReady(q({ status: VERIFY_STATUS.VOTING }), t0 + 100n * D), false);
});
