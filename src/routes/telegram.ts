import { Router } from "express";
import { isAddress } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { createTelegramLink, getTelegramLinkStatus, unlinkTelegram } from "../services/telegramLinks.js";

const telegramRouter = Router();
const body = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") });

async function signedIn(req: import("express").Request, res: import("express").Response): Promise<string | null> {
  const parsed = body.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "A valid wallet address is required." }); return null; }
  if (!await verifyWalletSession(bearerToken(req.header("authorization")), parsed.data.address)) {
    res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return null;
  }
  return parsed.data.address;
}

/** Whether personal alerts are available and this wallet is connected. */
telegramRouter.post("/status/session", async (req, res, next) => {
  try {
    const address = await signedIn(req, res);
    if (!address) return;
    return res.status(200).json(await getTelegramLinkStatus(address));
  } catch (error) { return next(error); }
});

/** A one-time link that opens the bot and connects this wallet when the person taps Start. */
telegramRouter.post("/link/session", async (req, res, next) => {
  try {
    const address = await signedIn(req, res);
    if (!address) return;
    const link = await createTelegramLink(address);
    if (!link) return res.status(503).json({ error: "Telegram alerts are not available right now." });
    return res.status(200).json(link);
  } catch (error) { return next(error); }
});

telegramRouter.post("/unlink/session", async (req, res, next) => {
  try {
    const address = await signedIn(req, res);
    if (!address) return;
    await unlinkTelegram(address);
    return res.status(200).json({ linked: false });
  } catch (error) { return next(error); }
});

export default telegramRouter;
