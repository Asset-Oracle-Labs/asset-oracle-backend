import { Router, type Request, type Response } from "express";
import { isAddress, getAddress } from "viem";
import { z } from "zod";
import { NETWORK } from "../config/network.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { getFeeTokenDecimals } from "../services/feeToken.js";
import { usdDisplayRates } from "../services/exchangeRateProvider.js";
import { gasSponsorOn, sponsorFirstGas } from "../services/gasSponsor.js";

/** Milestone 2 (easy onboarding): rates for showing amounts in a visitor's currency, and gas for new users. */
const router = Router();

/** Every currency against the US dollar (USDT is shown at par). Display only. */
export async function fxHandler(_req: Request, res: Response) {
  try {
    const { updatedAt, rates } = await usdDisplayRates();
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.json({ base: "USD", updatedAt, source: "ExchangeRate-API", sourceUrl: "https://www.exchangerate-api.com", rates });
  } catch {
    res.status(503).json({ error: "Rates are not available right now." });
  }
}

const REASONS: Record<string, string> = {
  off: "Free gas isn't offered right now.",
  already: "This wallet has already received its free gas.",
  "has-gas": "This wallet already has enough gas.",
  "no-funds": `Add at least a little ${NETWORK.feeToken.symbol} to this wallet first; free gas is for wallets ready to predict.`,
  "daily-limit": "Today's free gas has all been given out. Try again tomorrow.",
  "sponsor-empty": "Free gas is paused for now. Try again later.",
};

router.get("/status", (_req, res) => { res.json({ enabled: gasSponsorOn() }); });

router.post("/first/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    if (!await verifyWalletSession(bearerToken(req.header("authorization")), parsed.data.address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    const decimals = getFeeTokenDecimals();
    if (decimals === null) return res.status(503).json({ error: "Free gas is paused for now. Try again later." });
    const result = await sponsorFirstGas(getAddress(parsed.data.address), NETWORK.feeToken.address as `0x${string}`, decimals);
    if (!result.ok) return res.status(result.reason === "off" ? 503 : 409).json({ error: REASONS[result.reason], reason: result.reason });
    return res.status(201).json({ message: `Sent ${result.amountRwa} RWA for gas to your wallet. You're ready to predict.`, txHash: result.txHash });
  } catch (error) { return next(error); }
});

export default router;
