import { Router, type Request, type Response } from "express";
import { isAddress } from "viem";
import { z } from "zod";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { isAdminWallet, isMarketCreatorWallet } from "../services/adminAuth.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { marketProposalSchema } from "../services/marketValidation.js";
import {
  getMarketProposal,
  requestProposalChanges,
  resubmitProposalAfterChanges,
  setProposalReviewNote,
} from "../services/marketStore.js";
import { assertPaidSubmissionReadyForDecision } from "../services/paidSubmissionStore.js";
import {
  CHANGES_WINDOW_MINUTES,
  CHANGES_WINDOW_MS,
  MAX_REVIEW_NOTE_LENGTH,
  MIN_REVIEW_NOTE_LENGTH,
} from "../config/proposalReview.js";

const router = Router();
router.use(createRateLimiter({
  windowMs: 60_000,
  max: 30,
  message: "Proposal review limit reached. Wait before trying again.",
}));

const addressSchema = z.string().refine(isAddress, "Invalid wallet address");
const idSchema = z.string().uuid();
const noteSchema = z.string().trim().min(MIN_REVIEW_NOTE_LENGTH).max(MAX_REVIEW_NOTE_LENGTH);

function sessionToken(req: Request): string {
  return bearerToken(req.header("authorization"));
}

async function authorizeSession(req: Request, res: Response, address: string): Promise<boolean> {
  if (!await verifyWalletSession(sessionToken(req), address)) {
    res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return false;
  }
  return true;
}

async function authorizeReviewer(req: Request, res: Response, address: string): Promise<boolean> {
  if (!await authorizeSession(req, res, address)) return false;
  if (!isAdminWallet(address) && !isMarketCreatorWallet(address)) {
    res.status(403).json({ error: "Only the owner or a market maker can review proposals." });
    return false;
  }
  return true;
}

/** A reviewer sends a pending proposal back with a reason. A paid proposal's fee stays in escrow. */
router.post("/:id/request-changes", async (req, res, next) => {
  const parsed = z.object({ id: idSchema, address: addressSchema, note: noteSchema }).safeParse({
    id: req.params.id,
    address: req.body?.address,
    note: req.body?.note,
  });
  if (!parsed.success) {
    return res.status(400).json({
      error: `A valid proposal, reviewer wallet and a reason of ${MIN_REVIEW_NOTE_LENGTH} to ${MAX_REVIEW_NOTE_LENGTH} characters are required.`,
    });
  }
  const { id, address, note } = parsed.data;
  if (!await authorizeReviewer(req, res, address)) return;
  try {
    // Regional creators cannot edit, so a change request would only expire. The owner approves or rejects instead.
    if ((await getMarketProposal(id))?.reviewPath === "BOT") {
      return res.status(409).json({ error: "Regional creator proposals cannot be sent back for changes. Approve it, or reject it with a reason." });
    }
    try {
      await assertPaidSubmissionReadyForDecision(id);
    } catch (error) {
      return res.status(409).json({ error: error instanceof Error ? error.message : "This proposal's payment is not ready for review." });
    }
    const proposal = await requestProposalChanges(id, note);
    if (!proposal) {
      const existing = await getMarketProposal(id);
      if (!existing) return res.status(404).json({ error: "Proposal not found." });
      return res.status(409).json({ error: "Only a proposal that is waiting for review can be sent back for changes." });
    }
    return res.status(200).json({
      message: `Sent back to the proposer. They have ${CHANGES_WINDOW_MINUTES} minutes to resubmit. If they do not, the proposal closes and any fee is refunded.`,
      proposal,
    });
  } catch (error) {
    return next(error);
  }
});

/** Attach the reviewer's reason to a rejection (or update the reason on a change request). */
router.post("/:id/note", async (req, res, next) => {
  const parsed = z.object({ id: idSchema, address: addressSchema, note: noteSchema }).safeParse({
    id: req.params.id,
    address: req.body?.address,
    note: req.body?.note,
  });
  if (!parsed.success) {
    return res.status(400).json({
      error: `A valid proposal, reviewer wallet and a reason of ${MIN_REVIEW_NOTE_LENGTH} to ${MAX_REVIEW_NOTE_LENGTH} characters are required.`,
    });
  }
  const { id, address, note } = parsed.data;
  if (!await authorizeReviewer(req, res, address)) return;
  try {
    const proposal = await setProposalReviewNote(id, note);
    if (!proposal) return res.status(404).json({ error: "No rejected proposal or change request was found with that ID." });
    return res.status(200).json({ message: "Reason saved.", proposal });
  } catch (error) {
    return next(error);
  }
});

/**
 * The proposer's edit after a change request. Allowed only for the wallet that submitted the proposal,
 * only while it is waiting for changes, and only within the time window. Paid proposals need no new payment:
 * the original fee is still held in escrow.
 */
router.put("/:id/resubmit", async (req, res, next) => {
  const parsed = z.object({ id: idSchema, address: addressSchema, proposal: marketProposalSchema }).safeParse({
    id: req.params.id,
    address: req.body?.address,
    proposal: req.body?.proposal,
  });
  if (!parsed.success) {
    return res.status(400).json({ error: "A valid proposal ID, wallet address and complete proposal are required." });
  }
  const { id, address, proposal } = parsed.data;
  if (!await authorizeSession(req, res, address)) return;
  try {
    const updated = await resubmitProposalAfterChanges(id, address, proposal, CHANGES_WINDOW_MS);
    if (updated) {
      return res.status(200).json({ message: "Resubmitted. Your proposal is back in the review queue.", proposal: updated });
    }
    const existing = await getMarketProposal(id);
    if (!existing) return res.status(404).json({ error: "Proposal not found." });
    if (!existing.walletAddress || existing.walletAddress.toLowerCase() !== address.toLowerCase()) {
      return res.status(403).json({ error: "You can only edit your own proposals." });
    }
    if (existing.status !== "CHANGES_REQUESTED") {
      return res.status(409).json({ error: "This proposal is not waiting for changes." });
    }
    return res.status(409).json({ error: "The time to make changes has passed, so this proposal is closed." });
  } catch (error) {
    return next(error);
  }
});

export default router;
