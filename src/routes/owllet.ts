import express, { Router, type Request, type Response } from "express";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isAdminWallet } from "../services/adminAuth.js";
import {
  MAX_PREFILL_NAIRA, MAX_SESSIONS_PER_HOUR, MIN_PREFILL_NAIRA, OwlletApiError, createOwlletSession, handleOwlletEvent, listOwlletSessions, owlletChainOffers, owlletConfig,
  recentSessionCount, refreshOwlletSession, storedSession, verifyOwlletWebhook,
} from "../services/owllet.js";

/**
 * Owllet Pay Add money and Cash out (see services/owllet.ts). Until the Owllet settings are on the backend, the
 * site is told it isn't available, so nothing half-works.
 */
const router = Router();
const walletSchema = z.string().refine(isAddress, "Invalid wallet address");
const OFF = { enabled: false } as const;

async function signedWallet(req: Request): Promise<string | null> {
  const parsed = walletSchema.safeParse(req.body?.address);
  if (!parsed.success) return null;
  return (await verifyWalletSession(bearerToken(req.header("authorization")), parsed.data)) ? getAddress(parsed.data).toLowerCase() : null;
}

const failOwllet = (res: Response, error: unknown) => {
  if (error instanceof OwlletApiError && error.status === 400) return res.status(400).json({ error: "That payment session isn't valid." });
  console.error("Owllet request failed:", error instanceof Error ? error.message : "unknown error");
  return res.status(502).json({ error: "Owllet isn't answering right now. Try again in a few minutes." });
};

/** Whether Add money and Cash out are available, and on which chains (BNB Smart Chain and Base). */
router.get("/config", (_req, res) => {
  const config = owlletConfig();
  if (!config.enabled) return res.json(OFF);
  return res.json({ enabled: true, chains: owlletChainOffers() });
});

const createSchema = z.object({
  chainId: z.number().int().positive(),
  direction: z.enum(["add", "cashout"]),
  amountNaira: z.number().int().min(MIN_PREFILL_NAIRA).max(MAX_PREFILL_NAIRA).nullable().optional(),
});

/** Open an Owllet session for the signed-in wallet and return the widget address to frame. */
router.post("/sessions/session", async (req, res, next) => {
  try {
    const config = owlletConfig();
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!config.enabled) return res.status(503).json({ error: "Add money isn't available yet." });
    const parsed = createSchema.safeParse({ chainId: req.body?.chainId, direction: req.body?.direction, amountNaira: req.body?.amountNaira });
    if (!parsed.success) return res.status(400).json({ error: "Choose Add money or Cash out on BNB Smart Chain or Base." });
    if (!owlletChainOffers().some((chain) => chain.chainId === parsed.data.chainId)) {
      return res.status(409).json({ error: "Switch your wallet to BNB Smart Chain or Base to use Owllet." });
    }
    if (await recentSessionCount(wallet) >= MAX_SESSIONS_PER_HOUR) return res.status(429).json({ error: "Too many tries in the last hour. Wait a little and try again." });
    try {
      return res.status(201).json(await createOwlletSession(config, { direction: parsed.data.direction, wallet, chainId: parsed.data.chainId, amountNaira: parsed.data.amountNaira ?? null }));
    } catch (error) { return failOwllet(res, error); }
  } catch (error) { return next(error); }
});

/** The latest status of one of the wallet's own sessions (read from Owllet and stored). */
router.post("/sessions/:id/session", async (req, res, next) => {
  try {
    const config = owlletConfig();
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!config.enabled) return res.status(404).json({ error: "Payment session not found." });
    const id = String(req.params.id ?? "");
    const stored = await storedSession(id);
    if (!stored || stored.wallet !== wallet) return res.status(404).json({ error: "Payment session not found." });
    try {
      const fresh = await refreshOwlletSession(config, id);
      const row = fresh ?? stored;
      return res.json({ sessionId: row.session_id, direction: row.direction, chainId: Number(row.chain_id), status: row.status, fiatAmount: row.fiat_amount, cryptoAmount: row.crypto_amount, txHash: row.tx_hash });
    } catch (error) { return failOwllet(res, error); }
  } catch (error) { return next(error); }
});

/** Owner only: recent sessions for support (wallet, chain, status, amounts, transaction). No bank details are kept. */
router.post("/admin/sessions", async (req, res, next) => {
  try {
    const wallet = await signedWallet(req);
    if (!wallet) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(wallet)) return res.status(403).json({ error: "Only the owner can see payment sessions." });
    const config = owlletConfig();
    return res.json({
      enabled: config.enabled, missing: config.missing,
      sessions: (await listOwlletSessions(200)).map((row) => ({
        sessionId: row.session_id, wallet: row.wallet, chainId: Number(row.chain_id), direction: row.direction, status: row.status,
        fiatAmount: row.fiat_amount, cryptoAmount: row.crypto_amount, txHash: row.tx_hash,
        createdAt: row.created_at, completedAt: row.completed_at,
      })),
    });
  } catch (error) { return next(error); }
});

/**
 * Owllet's signed webhook. Mounted before the JSON parser with its own raw-body parser, because the signature covers
 * the exact bytes. Answers 200 at once and then reads the session from Owllet.
 */
export const owlletWebhookHandler = [
  express.raw({ type: "*/*", limit: "64kb" }),
  (req: Request, res: Response) => {
    const config = owlletConfig();
    if (!config.webhookSecret) return res.status(503).json({ error: "Webhook not configured." });
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const check = verifyOwlletWebhook({
      secret: config.webhookSecret, signatureHeader: req.header("x-owllet-signature"), timestampHeader: req.header("x-owllet-timestamp"), rawBody: raw,
    });
    if (!check.ok) {
      console.warn(`Owllet webhook refused: ${check.reason}.`);
      return res.status(401).json({ error: "Invalid signature." });
    }
    let payload: unknown;
    try { payload = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "Invalid JSON." }); }
    res.status(200).json({ received: true });
    if (!config.enabled) return undefined;
    void handleOwlletEvent(config, payload).catch((error) => {
      console.error("Owllet webhook could not be processed:", error instanceof Error ? error.message : "unknown error");
    });
    return undefined;
  },
];

export default router;
