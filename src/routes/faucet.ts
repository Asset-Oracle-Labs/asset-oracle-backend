import { Router } from "express";
import { isAddress, getAddress } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { claimTestUsdc, getFaucetStatus } from "../services/testUsdcFaucet.js";

const faucetRouter = Router();

/** Public: whether the faucet is open, how much it gives, and when this wallet can claim next. */
faucetRouter.get("/status", async (req, res, next) => {
  try {
    const raw = typeof req.query.address === "string" ? req.query.address : "";
    const wallet = raw && isAddress(raw) ? getAddress(raw) : null;
    return res.status(200).json(await getFaucetStatus(wallet));
  } catch (error) { return next(error); }
});

/** Signed-in wallets only, so a claim always comes from the wallet that receives it. */
faucetRouter.post("/claim/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    if (!await verifyWalletSession(bearerToken(req.header("authorization")), parsed.data.address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    const result = await claimTestUsdc(parsed.data.address, req.ip);
    if (!result.ok) return res.status(result.status).json({ error: result.error, nextClaimAt: result.nextClaimAt ?? null });
    return res.status(200).json(result);
  } catch (error) { return next(error); }
});

export default faucetRouter;
