import { Router, type Request } from "express";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { claimHolderBonus, holderBonusOverview, holderBonusStatus } from "../services/holderBonus.js";

/** Holder bonus: each wallet sees and claims its own bonus (signed session); the owner sees the overview. */
const router = Router();
const addressSchema = z.string().refine(isAddress, "Invalid wallet address");

async function signedWallet(req: Request) {
  const parsed = addressSchema.safeParse(req.body?.address);
  if (!parsed.success) return null;
  return (await verifyWalletSession(bearerToken(req.header("authorization")), parsed.data)) ? getAddress(parsed.data) : null;
}

router.post("/session", async (req, res, next) => {
  try {
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return res.json(await holderBonusStatus(wallet));
  } catch (error) { return next(error); }
});

router.post("/claim/session", async (req, res, next) => {
  try {
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const result = await claimHolderBonus(wallet);
    if ("error" in result) return res.status(409).json({ error: result.error });
    const message = result.claimed.length === 0
      ? "Nothing new to claim. You need at least the SHALOM minimum or an AssetClaw Genesis 625 NFT in this wallet."
      : `Claimed: ${result.claimed.map((kind) => (kind === "shalom" ? "SHALOM holder bonus" : "AssetClaw NFT holder bonus")).join(" and ")}.`;
    return res.json({ message, ...result });
  } catch (error) { return next(error); }
});

router.post("/admin/session", async (req, res, next) => {
  try {
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(wallet)) return res.status(403).json({ error: "Only the owner wallet can see this." });
    return res.json(await holderBonusOverview());
  } catch (error) { return next(error); }
});

export default router;
