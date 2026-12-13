import type { VerifyDisputeRow, VerifyRequestRow, VerifyVoteRow } from "./verifyRequests.js";

/**
 * The owner's read-only Validation page, Partner verify part: partner questions on Asset Oracle Verify that are not
 * finished yet. A question leaves the list once it is FINAL (settled, or INVALID and refunded) or CANCELLED.
 */
export const OPEN_PARTNER_STATUSES = ["ACCEPTED", "AWAITING_EVIDENCE", "VOTING", "PROPOSED", "DISPUTED"] as const;

const iso = (value: Date | string | null | undefined): string | null => (value ? new Date(value).toISOString() : null);

/** Pure: one partner question as the owner's page shows it, with the votes cast in the round now running. */
export function partnerQueueItem(row: VerifyRequestRow, votes: readonly VerifyVoteRow[], dispute: VerifyDisputeRow | null, validators: number) {
  const round = row.status === "DISPUTED" ? "dispute" : "resolution";
  const inRound = votes.filter((vote) => vote.round === round);
  return {
    id: row.id,
    status: row.status,
    question: row.question,
    category: row.category,
    chainId: row.chain_id,
    resolveAfter: iso(row.resolve_after),
    createdAt: iso(row.created_at),
    proposedAt: iso(row.proposed_at),
    proposedOutcome: row.status === "PROPOSED" ? row.outcome : null,
    challengeEndsAt: row.status === "PROPOSED" && row.proposed_at
      ? new Date(new Date(row.proposed_at).getTime() + row.challenge_window_seconds * 1000).toISOString()
      : null,
    round,
    votes: inRound.length,
    validators,
    voters: inRound.map((vote) => vote.validator_address.toLowerCase()),
    disputeFiledAt: iso(dispute?.filed_at),
    statusReason: row.status_reason,
  };
}
