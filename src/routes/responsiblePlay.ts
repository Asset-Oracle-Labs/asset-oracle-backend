import { Router, type Request } from "express";
import { isAddress } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { getFeeTokenDecimals } from "../services/feeToken.js";
import {
  COOL_OFF_DAYS, EXCLUSION_DAYS, blockedCountries, failClosedWithoutHistory, getPlaySettings, setDailyLimit, stakeAllowed, stakedToday,
  startBreak, visitorBlocked,
} from "../services/responsiblePlay.js";
import { visitorCountry } from "../services/clientOrigin.js";
import { isViewOnlyWallet } from "../services/adminAuth.js";

/**
 * Responsible play (each wallet's own limits and breaks) and the visitor's country check. Settings need the wallet's
 * signed session, so nobody can change or read another wallet's settings; the stake check is answered for the signed
 * wallet only.
 */
const router = Router();
const token = (req: Request) => bearerToken(req.header("authorization"));
const addressSchema = z.string().refine(isAddress, "Invalid wallet address");

async function signedWallet(req: Request): Promise<string | null> {
  const parsed = addressSchema.safeParse(req.body?.address);
  if (!parsed.success) return null;
  return (await verifyWalletSession(token(req), parsed.data)) ? parsed.data : null;
}

async function status(wallet: string) {
  const settings = await getPlaySettings(wallet);
  const today = await stakedToday(wallet, getFeeTokenDecimals());
  return { settings, stakedToday: today, check: stakeAllowed(settings, today), coolOffDays: COOL_OFF_DAYS, exclusionDays: EXCLUSION_DAYS };
}

router.post("/session", async (req, res, next) => {
  try {
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return res.json(await status(wallet));
  } catch (error) { return next(error); }
});

router.post("/limit/session", async (req, res, next) => {
  try {
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const parsed = z.object({ limit: z.number().int().min(1).max(1_000_000).nullable() }).safeParse({ limit: req.body?.limit });
    if (!parsed.success) return res.status(400).json({ error: "Set a whole number from 1 to 1,000,000, or remove the limit." });
    const { applied } = await setDailyLimit(wallet, parsed.data.limit);
    const message = applied === "now" ? "Your daily limit is in place now."
      : applied === "later" ? "Done. Raising or removing a limit takes effect in 24 hours."
      : "Nothing changed.";
    return res.json({ message, ...(await status(wallet)) });
  } catch (error) { return next(error); }
});

router.post("/break/session", async (req, res, next) => {
  try {
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const parsed = z.object({ kind: z.enum(["cool-off", "exclusion"]), days: z.number().int() }).safeParse({ kind: req.body?.kind, days: req.body?.days });
    if (!parsed.success) return res.status(400).json({ error: "Choose a break and its length." });
    const allowed: readonly number[] = parsed.data.kind === "cool-off" ? COOL_OFF_DAYS : EXCLUSION_DAYS;
    if (!allowed.includes(parsed.data.days)) return res.status(400).json({ error: "Choose one of the offered lengths." });
    await startBreak(wallet, parsed.data.kind, parsed.data.days);
    return res.json({ message: parsed.data.kind === "cool-off" ? "Your break has started. It can't be ended early." : "You're excluded for the period you chose. It can't be ended early.", ...(await status(wallet)) });
  } catch (error) { return next(error); }
});

/**
 * Before a stake, the site asks whether this wallet may stake this amount. The answer is only yes or no, so it says
 * nothing about which limit or break a wallet has; the wallet's owner sees the details after signing in.
 */
router.post("/check", async (req, res, next) => {
  try {
    const parsed = z.object({ address: addressSchema, amount: z.number().min(0).max(1e12) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A wallet address and an amount are required." });
    // The Support admin wallet only looks at markets: it may not stake, trade or bet.
    if (isViewOnlyWallet(parsed.data.address)) return res.json({ allowed: false });
    // A visitor from a country the site isn't offered in can't stake, whatever the site shows.
    if (visitorBlocked(visitorCountry(req), blockedCountries())) return res.json({ allowed: false });
    const settings = await getPlaySettings(parsed.data.address);
    const restricted = settings.dailyLimit !== null || settings.coolOffUntil !== null || settings.excludedUntil !== null;
    if (!restricted) return res.json({ allowed: true });
    const today = await stakedToday(parsed.data.address, getFeeTokenDecimals());
    // With a limit but no stake history available, today's stakes can't be counted. By default the stake goes through;
    // with RESPONSIBLE_PLAY_FAIL_CLOSED=true it is refused until the count is available.
    if (settings.dailyLimit !== null && today === null && !settings.coolOffUntil && !settings.excludedUntil) {
      return res.json({ allowed: !failClosedWithoutHistory() });
    }
    return res.json({ allowed: stakeAllowed(settings, today, parsed.data.amount).ok });
  } catch (error) { return next(error); }
});

/** The visitor's country, from Cloudflare when the request comes through it, and whether the site is offered there. */
export function geoHandler(req: Request, res: import("express").Response) {
  const country = visitorCountry(req);
  res.setHeader("Cache-Control", "no-store");
  res.json({ country, blocked: visitorBlocked(country, blockedCountries()) });
}

export default router;
