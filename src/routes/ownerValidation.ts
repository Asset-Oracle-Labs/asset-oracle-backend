import { Router } from "express";
import { isAddress } from "viem";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { verifyValidators, VERIFY_SEATS, verifyVotesToDecide } from "../services/verifyValidatorSet.js";
import { listOpenRequestsForOwner } from "../services/verifyResolutionStore.js";
import { partnerQueueItem } from "../services/ownerValidation.js";

/**
 * The owner's read-only Validation page (website: Admin › Validation). Votes and Disputes are read straight from the
 * chain by the website; this route serves the Partner verify part, which lives in the database.
 * Owner wallet only (signed session). Nothing here changes anything.
 */
const router = Router();

router.use(async (req, res, next) => {
  try {
    const address = String(req.header("x-wallet-address") ?? "").trim();
    if (!isAddress(address) || !await verifyWalletSession(bearerToken(req.header("authorization")), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again.", code: "SIGN_IN" });
    }
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can open the Validation page.", code: "NOT_OWNER" });
    return next();
  } catch (error) { return next(error); }
});

router.get("/partner", async (_req, res, next) => {
  try {
    const enabled = process.env.VERIFY_ENABLED === "true";
    const validators = verifyValidators().length || VERIFY_SEATS;
    const items = enabled ? await listOpenRequestsForOwner(200) : [];
    return res.json({
      enabled,
      validators,
      votesToDecide: verifyVotesToDecide(validators),
      count: items.length,
      requests: items.map(({ row, votes, dispute }) => partnerQueueItem(row, votes, dispute, validators)),
    });
  } catch (error) { return next(error); }
});

export default router;
