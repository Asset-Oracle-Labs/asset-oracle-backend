import { keccak256, toBytes, type Address, type Hex } from "viem";
import { CHANGES_WINDOW_MS } from "../config/proposalReview.js";
import { getPaidSubmissionConfig } from "./paidSubmissionConfig.js";
import { closeExpiredChangeRequest, listExpiredChangeRequests, setProposalReviewNote } from "./marketStore.js";
import { getPaidProposalEscrowContext } from "./paidProposalEscrowContext.js";
import { decidePaidMarketProposalAtomically } from "./decidePaidMarketProposal.js";
import { findLogInBlockRanges } from "../workers/marketLifecycleLogRecovery.js";
import { readEscrowPayment } from "./proposalEscrowPayment.js";

const escrowAbi = [
  { type: "function", name: "proposalPayments", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ name: "payer", type: "address" }, { name: "decision", type: "uint8" }] },
  { type: "function", name: "hasRole", stateMutability: "view", inputs: [{ name: "role", type: "bytes32" }, { name: "account", type: "address" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "rejectAndRefund", stateMutability: "nonpayable", inputs: [{ name: "proposalId", type: "bytes32" }], outputs: [] },
  { type: "event", name: "ProposalFeeRefunded", anonymous: false, inputs: [
    { indexed: true, name: "proposalId", type: "bytes32" }, { indexed: true, name: "payer", type: "address" },
    { indexed: false, name: "amount", type: "uint256" }, { indexed: false, name: "reviewer", type: "address" },
  ] },
] as const;

// Escrow decision values, matching ManualProposalFeeEscrow.Decision.
const DECISION_PENDING = 1;
const DECISION_REJECTED = 3;

export type ExpiryAction =
  | "CLOSE_FREE"
  | "REFUND"
  | "RECORD_EXISTING_REFUND"
  | "SKIP_NO_ESCROW"
  | "SKIP_NO_ROLE"
  | "SKIP_STATE";

/** Decide what to do with a change request nobody answered in time. Pure, so it can be tested without a chain. */
export function planExpiry(input: {
  hasPaidSubmission: boolean;
  paidStatus?: string;
  escrowConfigured: boolean;
  onchainDecision?: number;
  automationIsReviewer?: boolean;
}): ExpiryAction {
  if (!input.hasPaidSubmission) return "CLOSE_FREE";
  if (input.paidStatus !== "PAID_PENDING_REVIEW") return "SKIP_STATE";
  if (!input.escrowConfigured) return "SKIP_NO_ESCROW";
  if (input.onchainDecision === DECISION_REJECTED) return "RECORD_EXISTING_REFUND";
  if (input.onchainDecision !== DECISION_PENDING) return "SKIP_STATE";
  if (!input.automationIsReviewer) return "SKIP_NO_ROLE";
  return "REFUND";
}

export function buildClosedNote(original: string | null | undefined, paid: boolean): string {
  const previous = (original ?? "").trim();
  const closing = `Closed automatically: no changes were received within the time limit.${paid ? " Your fee has been refunded." : ""}`;
  return previous ? `${previous}\n\n${closing}` : closing;
}

// The clients come from the lifecycle worker; typed loosely because viem's client generics are very specific.
/* eslint-disable @typescript-eslint/no-explicit-any */
type ChainDeps = {
  publicClient: any;
  walletClient: any;
  account: Address;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export type ExpiryResult = { closedFree: number; refunded: number; skipped: number; failed: number };

/**
 * Close proposals whose change request was not answered within the window. A free proposal is simply
 * closed. A paid proposal's escrowed fee is refunded on-chain by the automation wallet (which needs the
 * escrow's reviewer role), then the proposal is closed. Safe to run repeatedly.
 */
export async function processExpiredChangeRequests(deps: ChainDeps): Promise<ExpiryResult> {
  const result: ExpiryResult = { closedFree: 0, refunded: 0, skipped: 0, failed: 0 };
  const expired = await listExpiredChangeRequests(CHANGES_WINDOW_MS);
  if (expired.length === 0) return result;

  const escrow = getPaidSubmissionConfig(process.env, { feeTokenDecimals: null }).escrowAddress as Address | null;
  let reviewerChecked: boolean | undefined;
  const automationIsReviewer = async (): Promise<boolean> => {
    if (reviewerChecked === undefined) {
      reviewerChecked = Boolean(await deps.publicClient.readContract({
        address: escrow, abi: escrowAbi, functionName: "hasRole",
        args: [keccak256(toBytes("REVIEWER_ROLE")), deps.account],
      }));
    }
    return reviewerChecked;
  };

  for (const proposal of expired) {
    try {
      const context = await getPaidProposalEscrowContext(proposal.id);
      let onchainDecision: number | undefined;
      // The payment's key: the proposal ID's hash on the live escrow, paymentKey(payer, id) on escrow V2 (AUD-I5).
      let paymentKey: Hex | undefined;
      if (context && escrow && context.status === "PAID_PENDING_REVIEW") {
        const record = await readEscrowPayment(deps.publicClient, escrow, context.payer, context.proposalIdHash as Hex);
        onchainDecision = record.decision;
        paymentKey = record.key;
      }
      const action = planExpiry({
        hasPaidSubmission: Boolean(context),
        paidStatus: context?.status,
        escrowConfigured: Boolean(escrow),
        onchainDecision,
        automationIsReviewer: onchainDecision === DECISION_PENDING ? await automationIsReviewer() : undefined,
      });

      if (action === "CLOSE_FREE") {
        await closeExpiredChangeRequest(proposal.id, buildClosedNote(proposal.reviewNote, false));
        result.closedFree++;
        console.log(`Closed proposal ${proposal.id}: no changes received within the time limit.`);
        continue;
      }
      if (action === "SKIP_NO_ESCROW" || action === "SKIP_NO_ROLE" || action === "SKIP_STATE") {
        result.skipped++;
        console.warn(
          `Proposal ${proposal.id} waited too long for changes but was not refunded automatically (${action}). ` +
          "A reviewer can still reject it from the dashboard, which refunds the fee.",
        );
        continue;
      }

      let refundTxHash: Hex | undefined;
      if (action === "REFUND") {
        const hash = await deps.walletClient.writeContract({
          address: escrow, abi: escrowAbi, functionName: "rejectAndRefund", args: [paymentKey!],
        }) as Hex;
        const receipt = await deps.publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
        if (receipt.status !== "success") throw new Error(`Refund transaction failed: ${hash}`);
        refundTxHash = hash;
      } else {
        // The refund already happened on-chain but was not recorded. Recover its transaction hash from the escrow log.
        const latest = await deps.publicClient.getBlockNumber() as bigint;
        const log = await findLogInBlockRanges(
          latest,
          (fromBlock, toBlock) => deps.publicClient.getLogs({
            address: escrow, event: escrowAbi[3], args: { proposalId: context!.proposalIdHash as Hex }, fromBlock, toBlock,
          }) as Promise<readonly { transactionHash: Hex }[]>,
          () => true,
        );
        if (!log?.transactionHash) throw new Error(`The refund for proposal ${proposal.id} is on-chain but its transaction could not be found. Reconcile manually.`);
        refundTxHash = log.transactionHash;
      }

      const decided = await decidePaidMarketProposalAtomically({
        proposalId: proposal.id,
        decision: "REJECTED",
        decisionTxHash: refundTxHash,
      });
      if (decided !== "UPDATED") throw new Error(`Refund sent (${refundTxHash}) but the proposal could not be closed (${decided}). Reconcile manually.`);
      await setProposalReviewNote(proposal.id, buildClosedNote(proposal.reviewNote, true));
      result.refunded++;
      console.log(`Refunded and closed proposal ${proposal.id}: ${refundTxHash}`);
    } catch (error) {
      result.failed++;
      console.error(`Could not close expired change request ${proposal.id}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return result;
}
