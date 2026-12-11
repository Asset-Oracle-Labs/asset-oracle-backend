import { Router, type Request } from "express";
import { isAddress } from "viem";
import { z } from "zod";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import {
  finishPasskeyCheck,
  finishPasskeyRegistration,
  getPasskeyStatus,
  removePasskey,
  startPasskeyCheck,
  startPasskeyRegistration,
} from "../services/adminPasskeys.js";
import { bearerToken } from "../services/walletAuth.js";

/**
 * Passkeys (fingerprint or face) for admin wallets. Every route needs the wallet's signed-in session (Authorization:
 * Bearer token) and its address. These routes read the session without the passkey check, because they are where the
 * check happens. Errors meant for the user are PublicErrors, which the error handler passes on with their message.
 */
const adminPasskeysRouter = Router();

const address = z.string().refine(isAddress, "Invalid wallet address");
const b64url = z.string().min(1).max(8192).regex(/^[A-Za-z0-9_-]+$/);

/** What the browser returns from navigator.credentials. The WebAuthn library checks the rest. */
const credentialBase = {
  id: b64url.max(1366),
  rawId: b64url.max(1366),
  type: z.literal("public-key"),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
};
const registrationResponse = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: b64url,
    attestationObject: b64url.max(16384),
    authenticatorData: b64url.max(16384).optional(),
    transports: z.array(z.string().max(32)).max(10).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: b64url.optional(),
  }),
});
const authenticationResponse = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: b64url,
    authenticatorData: b64url,
    signature: b64url,
    userHandle: z.string().max(1024).optional(),
  }),
});

function context(req: Request, wallet: string) {
  return { address: wallet, token: bearerToken(req.header("authorization")), origin: req.header("origin") };
}

function invalid(res: import("express").Response, message = "A valid wallet address is required.") {
  return res.status(400).json({ error: message });
}

adminPasskeysRouter.post("/status", async (req, res) => {
  const parsed = z.object({ address }).safeParse(req.body);
  if (!parsed.success) return invalid(res);
  return res.json(await getPasskeyStatus(context(req, parsed.data.address)));
});

adminPasskeysRouter.post("/register/options", async (req, res) => {
  const parsed = z.object({ address, label: z.string().max(200).optional() }).safeParse(req.body);
  if (!parsed.success) return invalid(res);
  return res.json({ options: await startPasskeyRegistration({ ...context(req, parsed.data.address), label: parsed.data.label }) });
});

adminPasskeysRouter.post("/register", async (req, res) => {
  const parsed = z.object({ address, response: registrationResponse }).safeParse(req.body);
  if (!parsed.success) return invalid(res, "The device's answer was incomplete. Try again.");
  const status = await finishPasskeyRegistration({ ...context(req, parsed.data.address), response: parsed.data.response as RegistrationResponseJSON });
  return res.status(201).json({ message: "Device added.", status });
});

adminPasskeysRouter.post("/check/options", async (req, res) => {
  const parsed = z.object({ address }).safeParse(req.body);
  if (!parsed.success) return invalid(res);
  return res.json({ options: await startPasskeyCheck(context(req, parsed.data.address)) });
});

adminPasskeysRouter.post("/check", async (req, res) => {
  const parsed = z.object({ address, response: authenticationResponse }).safeParse(req.body);
  if (!parsed.success) return invalid(res, "The device's answer was incomplete. Try again.");
  const status = await finishPasskeyCheck({ ...context(req, parsed.data.address), response: parsed.data.response as AuthenticationResponseJSON });
  return res.json({ message: "Confirmed.", status });
});

adminPasskeysRouter.post("/remove", async (req, res) => {
  const parsed = z.object({ address, credentialId: b64url.max(1366) }).safeParse(req.body);
  if (!parsed.success) return invalid(res, "Choose a device to remove.");
  const status = await removePasskey({ ...context(req, parsed.data.address), credentialId: parsed.data.credentialId });
  return res.json({ message: "Device removed.", status });
});

export default adminPasskeysRouter;
