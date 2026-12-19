import { Router } from "express";
import { isAddress } from "viem";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { verifyValidators, VERIFY_SEATS, verifyVotesToDecide } from "../services/verifyValidatorSet.js";
import { listOpenRequestsForOwner } from "../services/verifyResolutionStore.js";
import { partnerQueueItem } from "../services/ownerValidation.js";
import { database } from "../config/database.js";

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

/**
 * Admin › Validation › Late: when each published market's result was due (its resolution time), so the website can
 * list markets past that time with no result. The website reads where each one is stuck from the chain. Only markets
 * due in the last 60 days; a market not listed here falls back to its close time on the website.
 */
router.get("/result-times", async (req, res, next) => {
  try {
    const chainId = Number(req.query.chainId);
    const manager = String(req.query.manager ?? "").trim();
    if (!Number.isSafeInteger(chainId) || chainId <= 0 || !isAddress(manager)) {
      return res.status(400).json({ error: "chainId and manager are required." });
    }
    const rows = await database.query<{ market_id: string; resolves_at: Date }>(
      `SELECT cp.market_id, p."resolvesAt" AS resolves_at
         FROM market_chain_publications cp
         JOIN market_proposals p ON p.id = cp.proposal_id
        WHERE cp.chain_id = $1 AND lower(cp.manager_address) = $2 AND p.status = 'APPROVED'
          AND p."resolvesAt" <= NOW() AND p."resolvesAt" >= NOW() - INTERVAL '60 days'
        ORDER BY p."resolvesAt" ASC LIMIT 2000`,
      [chainId, manager.toLowerCase()],
    ).catch((error: { code?: string }) => {
      if (error?.code === "42P01") return { rows: [] as Array<{ market_id: string; resolves_at: Date }> };
      throw error;
    });
    return res.json({
      chainId,
      resultTimes: Object.fromEntries(rows.rows.map((row) => [row.market_id, new Date(row.resolves_at).toISOString()])),
    });
  } catch (error) { return next(error); }
});

export default router;
