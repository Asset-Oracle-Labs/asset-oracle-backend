import { Router } from "express";
import { isAddress } from "viem";
import { claimsFor, monthlyReferralLeaderboard } from "../services/rewardsProgramme.js";
import { refreshKnownValidators } from "../services/referralEligibility.js";

/**
 * Rewards (services/rewardsProgramme.ts). A wallet's weekly earnings and, for posted weeks, the proof its own wallet
 * needs to claim from the rewards pot. Amounts are earnings, never stakes. Public, like the pot itself.
 */
const rewardsRouter = Router();

rewardsRouter.get("/claims/:address", async (req, res, next) => {
  try {
    const address = String(req.params.address ?? "");
    if (!isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required." });
    return res.json({ wallet: address.toLowerCase(), weeks: await claimsFor(address) });
  } catch (error) { return next(error); }
});

/** Monthly referral leaderboard: real users brought this month (or ?month=YYYY-MM), Lagos time. */
rewardsRouter.get("/referral-leaderboard/monthly", async (req, res, next) => {
  try {
    await refreshKnownValidators();
    const raw = typeof req.query.month === "string" ? req.query.month.trim() : "";
    const month = /^\d{4}-\d{2}$/.test(raw) ? raw : undefined;
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ month: month ?? null, leaderboard: await monthlyReferralLeaderboard(month) });
  } catch (error) { return next(error); }
});

export default rewardsRouter;
