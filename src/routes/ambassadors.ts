import { Router, type Request, type Response } from "express";
import { isAddress } from "viem";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { refreshKnownValidators } from "../services/referralEligibility.js";
import {
  activeAmbassadors, addAmbassador, ambassadorReport, boostSetting, referredUsers, removeAmbassador, setBoostPercent,
} from "../services/ambassadors.js";

/**
 * Ambassadors (services/ambassadors.ts). The list of ambassador wallets is public, so the site can tag them on the
 * leaderboards. Everything else is for the owner wallet only, with a verified wallet session.
 */
const ambassadorsRouter = Router();

/** The owner's wallet (lower case), or null after answering the request with the reason. */
async function owner(req: Request, res: Response): Promise<string | null> {
  const address = req.body?.address;
  if (typeof address !== "string" || !isAddress(address)) { res.status(400).json({ error: "A valid wallet address is required." }); return null; }
  if (!await verifyWalletSession(bearerToken(req.header("authorization")), address)) {
    res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return null;
  }
  if (!isAdminWallet(address)) { res.status(403).json({ error: "Only the owner wallet can manage ambassadors." }); return null; }
  return address.toLowerCase();
}

/** Public: active ambassador wallets, for the Ambassador tag. Notes stay private. */
ambassadorsRouter.get("/", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ wallets: [...await activeAmbassadors()] });
  } catch (error) { return next(error); }
});

/** Owner: each ambassador with their referrals, and the boost setting. */
ambassadorsRouter.post("/admin/session", async (req, res, next) => {
  try {
    if (!await owner(req, res)) return;
    const [ambassadors, boost] = await Promise.all([ambassadorReport(), boostSetting()]);
    return res.json({ ambassadors, boostPercent: boost.percent, boostSetAt: boost.since?.toISOString() ?? null });
  } catch (error) { return next(error); }
});

/** Owner: the wallets one ambassador brought, with whether each is active. */
ambassadorsRouter.post("/admin/referred/session", async (req, res, next) => {
  try {
    if (!await owner(req, res)) return;
    const wallet = req.body?.wallet;
    if (typeof wallet !== "string" || !isAddress(wallet)) return res.status(400).json({ error: "Enter a valid wallet address." });
    return res.json({ wallet: wallet.toLowerCase(), referred: await referredUsers(wallet) });
  } catch (error) { return next(error); }
});

ambassadorsRouter.post("/admin/add/session", async (req, res, next) => {
  try {
    const by = await owner(req, res);
    if (!by) return;
    const wallet = req.body?.wallet;
    if (typeof wallet !== "string") return res.status(400).json({ error: "Enter a valid wallet address." });
    await refreshKnownValidators();
    await addAmbassador({ wallet, label: req.body?.label, by });
    return res.status(201).json({ ok: true });
  } catch (error) {
    if (error instanceof Error && /valid wallet|can't be an ambassador/.test(error.message)) return res.status(400).json({ error: error.message });
    return next(error);
  }
});

ambassadorsRouter.post("/admin/remove/session", async (req, res, next) => {
  try {
    const by = await owner(req, res);
    if (!by) return;
    const wallet = req.body?.wallet;
    if (typeof wallet !== "string" || !isAddress(wallet)) return res.status(400).json({ error: "Enter a valid wallet address." });
    if (!await removeAmbassador({ wallet, by })) return res.status(404).json({ error: "That wallet isn't an active ambassador." });
    return res.json({ ok: true });
  } catch (error) { return next(error); }
});

ambassadorsRouter.post("/admin/boost/session", async (req, res, next) => {
  try {
    const by = await owner(req, res);
    if (!by) return;
    return res.json({ boostPercent: await setBoostPercent(req.body?.percent, by) });
  } catch (error) {
    if (error instanceof Error && /boost must be/.test(error.message)) return res.status(400).json({ error: error.message });
    return next(error);
  }
});

export default ambassadorsRouter;
