/**
 * Pure lifecycle eligibility rules shared by the worker and unit tests.
 * Status values match AssetOracleMarketManager:
 * 0 OPEN, 1 CLOSED, 2 DISPUTED, 3 SETTLED, 6 ARBITRATION.
 */
export function isMarketClosable(status: number, closeTime: bigint, now: bigint): boolean {
  return status === 0 && closeTime <= now;
}

export function isUnresolvedRefundDue(
  status: number,
  closeTime: bigint,
  challengePeriod: bigint,
  now: bigint,
): boolean {
  return status === 1 && closeTime + challengePeriod <= now;
}

export function isMarketFinalizable(
  status: number,
  resolvedAt: bigint,
  challengePeriod: bigint,
  now: bigint,
): boolean {
  return status === 2 && resolvedAt + challengePeriod <= now;
}

export function isDisputeRefundDue(
  status: number,
  resolvedAt: bigint,
  disputeResolutionTimeout: bigint,
  now: bigint,
): boolean {
  return status === 6 && resolvedAt + disputeResolutionTimeout <= now;
}

export function canProcessPayoutBatch(
  status: number,
  batchesProcessed: number,
  maxBatchesPerRun: number,
): boolean {
  return status === 3 && batchesProcessed < maxBatchesPerRun;
}

/**
 * A refundable (4) or cancelled (5) market whose refunds the bot can send on in batches. Only
 * version 4 and later contracts have `distributeRefunds`; on older ones participants claim it themselves.
 */
export function canProcessRefundBatch(
  status: number,
  contractSendsRefunds: boolean,
  batchesProcessed: number,
  maxBatchesPerRun: number,
): boolean {
  return contractSendsRefunds && (status === 4 || status === 5) && batchesProcessed < maxBatchesPerRun;
}

/** A stale or out-of-range persisted cursor safely restarts at index zero. */
export function normalizePayoutStartIndex(participantCount: number, persistedNextIndex: number): number {
  if (!Number.isFinite(participantCount) || participantCount <= 0) return 0;
  if (!Number.isInteger(persistedNextIndex) || persistedNextIndex < 0 || persistedNextIndex >= participantCount) return 0;
  return persistedNextIndex;
}

export function getPayoutBatchSize(
  participantCount: number,
  startIndex: number,
  maxBatchSize: number,
): number {
  if (!Number.isFinite(participantCount) || !Number.isFinite(startIndex) || !Number.isFinite(maxBatchSize)) return 0;
  if (participantCount <= 0 || startIndex < 0 || startIndex >= participantCount || maxBatchSize <= 0) return 0;
  return Math.min(Math.floor(maxBatchSize), participantCount - Math.floor(startIndex));
}


/** Expiry blocks a new publication, but must not block reconciliation of an existing attempt. */
export function isProposalExpiredForNewPublication(closesAt: string | Date, now = Date.now()): boolean {
  const closeTime = Date.parse(String(closesAt));
  return !Number.isFinite(closeTime) || closeTime <= now;
}

// ------------------------------------------------------------------ Markets V5 + Asset Oracle Verify

/** Verify question status values (AssetOracleVerify.Status). */
export const VERIFY_STATUS = { NONE: 0, VOTING: 1, PROPOSED: 2, DISPUTED: 3, FINAL: 4 } as const;
export const VERIFY_VOTING_PERIOD_SECONDS = 48n * 3600n;
export const VERIFY_DISPUTE_TIMEOUT_SECONDS = 7n * 24n * 3600n;
export const V5_RESOLUTION_SAFETY_TIMEOUT_SECONDS = 30n * 24n * 3600n;

export type VerifyQuestionTiming = {
  status: number;
  askedAt: bigint;
  proposedAt: bigint;
  disputeFiledAt: bigint;
  challengePeriod: bigint;
};

/** Verify's result is final, or ready to be made final by finalizeMarket (window over, or dispute timed out). */
export function isVerifyResultReady(question: VerifyQuestionTiming, now: bigint): boolean {
  if (question.status === VERIFY_STATUS.FINAL) return true;
  if (question.status === VERIFY_STATUS.PROPOSED) return question.proposedAt + question.challengePeriod <= now;
  if (question.status === VERIFY_STATUS.DISPUTED) return question.disputeFiledAt + VERIFY_DISPUTE_TIMEOUT_SECONDS <= now;
  return false;
}

/**
 * What the bot does for a CLOSED version 5 market: settle it on Verify's result when ready, close Verify's voting
 * after 48 hours without a majority (INVALID, still disputable), use the 30-day safety refund only when Verify cannot
 * finish, otherwise wait.
 */
export function v5ClosedMarketAction(
  question: VerifyQuestionTiming | null,
  closeTime: bigint,
  now: bigint,
): "finalize" | "expire-voting" | "safety-refund" | "wait" {
  if (question && isVerifyResultReady(question, now)) return "finalize";
  // Once the 30-day safety limit is reached, refund a question that is still stuck in VOTING
  // rather than retrying expireVoting forever. Verify's PROPOSED/DISPUTED results remain finalizable.
  if (closeTime + V5_RESOLUTION_SAFETY_TIMEOUT_SECONDS <= now) return "safety-refund";
  if (question && question.status === VERIFY_STATUS.VOTING && question.askedAt + VERIFY_VOTING_PERIOD_SECONDS <= now) return "expire-voting";
  return "wait";
}
