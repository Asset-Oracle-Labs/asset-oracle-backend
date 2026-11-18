import { keccak256, stringToHex, type Address, type Hex } from "viem";
import { database } from "../config/database.js";
import { getPaidSubmissionConfig } from "./paidSubmissionConfig.js";

/**
 * ProposalFeeEscrow version 2 lets a payer take the fee back when nobody reviewed the proposal within
 * 14 days. This finds those on-chain reclaims and closes the matching proposals, so a reviewer never
 * tries to approve or reject a fee that is no longer in the escrow. Safe to run repeatedly.
 */

/** Escrow Decision value for a fee the payer reclaimed (ProposalFeeEscrow v2). */
export const DECISION_RECLAIMED = 4;
const REVIEW_TIMEOUT_DAYS = 14;
const MAX_PER_RUN = 50;

const escrowAbi = [
  { type: "function", name: "proposalPayments", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ name: "payer", type: "address" }, { name: "decision", type: "uint8" }] },
] as const;

export const RECLAIMED_NOTE = "Closed: the proposal fee was taken back by the proposer after 14 days without a review.";

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function syncReclaimedProposalFees(deps: { publicClient: any }): Promise<number> {
/* eslint-enable @typescript-eslint/no-explicit-any */
  const escrow = getPaidSubmissionConfig(process.env, { feeTokenDecimals: null }).escrowAddress as Address | null;
  if (!escrow) return 0;
  const candidates = await database.query<{ id: string; proposal_id: string }>(
    `SELECT id, proposal_id FROM paid_market_submissions
      WHERE status = 'PAID_PENDING_REVIEW' AND updated_at < NOW() - INTERVAL '${REVIEW_TIMEOUT_DAYS} days'
      ORDER BY updated_at ASC LIMIT ${MAX_PER_RUN}`,
  );
  let closed = 0;
  for (const row of candidates.rows) {
    try {
      const record = await deps.publicClient.readContract({
        address: escrow, abi: escrowAbi, functionName: "proposalPayments", args: [keccak256(stringToHex(row.proposal_id)) as Hex],
      }) as readonly [Address, number];
      if (Number(record[1]) !== DECISION_RECLAIMED) continue;
      const client = await database.connect();
      try {
        await client.query("BEGIN");
        const updated = await client.query(
          "UPDATE paid_market_submissions SET status = 'REFUNDED', updated_at = NOW() WHERE id = $1 AND status = 'PAID_PENDING_REVIEW'",
          [row.id],
        );
        if (updated.rowCount === 1) {
          await client.query(
            `UPDATE market_proposals
                SET status = 'REJECTED', visibility = 'PRIVATE',
                    review_note = CASE WHEN COALESCE(review_note, '') = '' THEN $2 ELSE review_note || E'\\n\\n' || $2 END
              WHERE id = $1 AND status IN ('PENDING_APPROVAL', 'CHANGES_REQUESTED')`,
            [row.proposal_id, RECLAIMED_NOTE],
          );
          closed++;
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.warn(`Could not check proposal fee ${row.id} for a reclaim:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return closed;
}
