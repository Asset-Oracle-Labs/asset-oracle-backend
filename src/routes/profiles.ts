import { Router } from "express";
import { isAddress } from "viem";
import { z } from "zod";
import { NETWORK } from "../config/network.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { clientIp } from "../services/clientOrigin.js";
import { checkReferralCode, checkUsername, nextUsernameChange, referrerWindow } from "../services/profileRules.js";
import {
  addPersonalCode, attributeReferral, changeUsername, createProfile, getProfile, hasPredicted, ReferralError, referralCodeTaken, referrerOf,
  resolveReferralCode, uniqueViolation, usernameTaken,
} from "../services/profileStore.js";
import { referralExclusion } from "../services/referralEligibility.js";
import { fingerprintIp } from "../services/referralStore.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";

/**
 * Usernames and personal referral codes (owner, 21 Dec 2026). Every wallet sets a username on its first visit after
 * connecting; wallets that take part in referrals also pick a referral code (5 to 8 letters or numbers) and may say
 * who referred them. Saving needs the site's usual free wallet sign-in, so nobody can claim a name for someone
 * else's wallet. After that the setup page never shows again.
 */
const profilesRouter = Router();
const IS_MAINNET = NETWORK.name === "mainnet";

function sessionToken(req: import("express").Request): string {
  return bearerToken(req.header("authorization"));
}

async function profileView(address: string) {
  const wallet = address.toLowerCase();
  const [profile, referrer, predicted] = await Promise.all([getProfile(wallet), referrerOf(wallet), hasPredicted(wallet)]);
  const teamWallet = referralExclusion(wallet) !== null;
  const window = referrerWindow({ joinedAt: profile?.createdAt ?? null, hasPredicted: predicted });
  const next = nextUsernameChange(profile?.usernameChangedAt ?? null);
  return {
    address: wallet,
    needsSetup: !profile || (!teamWallet && !profile.referralCode),
    username: profile?.username ?? null,
    referralCode: teamWallet ? null : profile?.referralCode ?? null,
    teamWallet,
    joinedAt: profile?.createdAt ?? null,
    usernameChangeAvailableAt: next ? next.toISOString() : null,
    referrerSet: Boolean(referrer),
    canAddReferrer: !teamWallet && !referrer && window.open,
    addReferrerUntil: !teamWallet && !referrer && window.open ? window.until.toISOString() : null,
    adultConfirmationNeeded: IS_MAINNET,
  };
}

/** Is this username or code free? For the setup page's live check. Public; reveals only taken or free. */
profilesRouter.get("/check", async (req, res, next) => {
  try {
    const address = typeof req.query.address === "string" && isAddress(req.query.address) ? req.query.address.toLowerCase() : undefined;
    const out: Record<string, { ok: boolean; error?: string; username?: string }> = {};
    if (typeof req.query.username === "string") {
      const rule = checkUsername(req.query.username, { allowReserved: Boolean(address && isAdminWallet(address)) });
      out.username = !rule.ok ? { ok: false, error: rule.error }
        : await usernameTaken(rule.value, address) ? { ok: false, error: `@${rule.value} is taken. Try another.` } : { ok: true };
    }
    if (typeof req.query.code === "string") {
      const rule = checkReferralCode(req.query.code);
      out.code = !rule.ok ? { ok: false, error: rule.error }
        : await referralCodeTaken(rule.value, address) ? { ok: false, error: `${rule.value} is taken. Try another.` } : { ok: true };
    }
    if (typeof req.query.referrer === "string" && req.query.referrer.trim()) {
      const resolved = await resolveReferralCode(req.query.referrer);
      if (!resolved) out.referrer = { ok: false, error: "No one has that referral code. Check the spelling." };
      else if (address && resolved.ownerWallet === address) out.referrer = { ok: false, error: "That's your own code. You can't refer yourself." };
      else if (referralExclusion(resolved.ownerWallet)) out.referrer = { ok: false, error: "This referral code is not active." };
      else {
        const profile = await getProfile(resolved.ownerWallet);
        out.referrer = profile ? { ok: true, username: profile.username } : { ok: true };
      }
    }
    return res.json(out);
  } catch (error) { return next(error); }
});

/** A wallet's profile: username, referral code and whether it still has to pass the setup page. Public. */
profilesRouter.get("/:address", async (req, res, next) => {
  try {
    const address = String(req.params.address ?? "");
    if (!isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required." });
    return res.json(await profileView(address));
  } catch (error) { return next(error); }
});

/** The setup page: username, referral code, who referred you, and (mainnet) the 18+ confirmation. Once only. */
profilesRouter.post("/setup/session", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      username: z.string().max(40),
      referralCode: z.string().max(40).optional().nullable(),
      referrerCode: z.string().max(40).optional().nullable(),
      adultConfirmed: z.boolean().optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a username and a referral code." });
    const { address, username, referralCode, referrerCode, adultConfirmed } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const wallet = address.toLowerCase();
    const teamWallet = referralExclusion(wallet) !== null;
    if (IS_MAINNET && adultConfirmed !== true) return res.status(400).json({ field: "adult", error: "Confirm that you are 18 or older to continue." });

    const existing = await getProfile(wallet);
    if (existing && (teamWallet || existing.referralCode)) return res.status(409).json({ error: "Your profile is already set up.", profile: await profileView(wallet) });

    const name = checkUsername(username, { allowReserved: isAdminWallet(wallet) });
    if (!name.ok) return res.status(400).json({ field: "username", error: name.error });
    if (!existing && await usernameTaken(name.value, wallet)) return res.status(409).json({ field: "username", error: `@${name.value} is taken. Try another.` });

    let code: string | null = null;
    if (!teamWallet) {
      const rule = checkReferralCode(referralCode ?? "");
      if (!rule.ok) return res.status(400).json({ field: "code", error: rule.error });
      if (await referralCodeTaken(rule.value, wallet)) return res.status(409).json({ field: "code", error: `${rule.value} is taken. Try another.` });
      code = rule.value;
    }

    const referrerText = teamWallet ? "" : (referrerCode ?? "").trim();
    if (referrerText) {
      const resolved = await resolveReferralCode(referrerText);
      if (!resolved) return res.status(400).json({ field: "referrer", error: "No one has that referral code. Check the spelling." });
      if (resolved.ownerWallet === wallet) return res.status(400).json({ field: "referrer", error: "That's your own code. You can't refer yourself." });
    }

    try {
      if (existing) {
        // Only a wallet that set a username before referral codes existed gets here: add its code.
        if (code) await addPersonalCode(wallet, code);
      } else {
        await createProfile({ wallet, username: name.value, referralCode: code, adultConfirmed: adultConfirmed === true });
      }
    } catch (error) {
      const clash = uniqueViolation(error);
      if (clash === "username") return res.status(409).json({ field: "username", error: `@${name.value} was just taken. Try another.` });
      if (clash === "code") return res.status(409).json({ field: "code", error: `${code} was just taken. Try another.` });
      if (clash === "wallet") return res.status(409).json({ error: "Your profile is already set up.", profile: await profileView(wallet) });
      throw error;
    }

    let referral: { status: string; reviewFlagged: boolean } | null = null;
    let referralNote: string | null = null;
    if (referrerText) {
      try {
        const result = await attributeReferral({ invited: wallet, code: referrerText, ipHash: fingerprintIp(clientIp(req)) });
        referral = { status: result.status, reviewFlagged: result.reviewFlagged };
      } catch (error) {
        if (!(error instanceof ReferralError)) throw error;
        // The profile is saved; say why the referral wasn't added (for example, the wallet already predicted).
        referralNote = error.message;
      }
    }
    return res.status(201).json({ profile: await profileView(wallet), referral, referralNote });
  } catch (error) { return next(error); }
});

/** Change the username, at most once every 30 days. The referral code never changes. */
profilesRouter.post("/username/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address"), username: z.string().max(40) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a username." });
    const { address, username } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const wallet = address.toLowerCase();
    const profile = await getProfile(wallet);
    if (!profile) return res.status(404).json({ error: "Set up your profile first." });
    const wait = nextUsernameChange(profile.usernameChangedAt);
    if (wait) return res.status(429).json({ error: `You can change your username again on ${wait.toISOString().slice(0, 10)}.`, availableAt: wait.toISOString() });
    const name = checkUsername(username, { allowReserved: isAdminWallet(wallet) });
    if (!name.ok) return res.status(400).json({ field: "username", error: name.error });
    if (name.value === profile.username) return res.json({ profile: await profileView(wallet) });
    if (await usernameTaken(name.value, wallet)) return res.status(409).json({ field: "username", error: `@${name.value} is taken. Try another.` });
    try {
      await changeUsername(wallet, name.value);
    } catch (error) {
      if (uniqueViolation(error) === "username") return res.status(409).json({ field: "username", error: `@${name.value} was just taken. Try another.` });
      throw error;
    }
    return res.json({ profile: await profileView(wallet) });
  } catch (error) { return next(error); }
});

export default profilesRouter;
