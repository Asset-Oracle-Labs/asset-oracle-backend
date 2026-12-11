import { createHash } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { getAddress } from "viem";
import { database } from "../config/database.js";
import { passkeyRecoveryUntil, passkeyRoleFor, PublicError, type PasskeyRole } from "./adminPasskeyPolicy.js";
import {
  clearOtherWalletSessionPasskeyChecks,
  hashSessionToken,
  markWalletSessionPasskeyVerified,
  readWalletSession,
  resolveSignInOrigin,
} from "./walletAuth.js";

/**
 * Passkeys (fingerprint, face or device PIN) for admin wallets, with the open-source WebAuthn library
 * @simplewebauthn/server. The server keeps only each device's public key; the fingerprint or face never leaves
 * the device. See adminPasskeyPolicy.ts for who needs one and how a session that skipped the check is refused.
 *
 * Every step needs the wallet's own signed-in session, and each check is tied to that session: passing the check
 * marks only the session that asked for it.
 */

/** How long the browser has to answer one passkey request. */
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;
/** Enough for every phone, laptop and security key someone keeps. */
export const MAX_PASSKEYS_PER_WALLET = 10;
const LABEL_MAX_LENGTH = 40;
/** ES256 (most devices), RS256 (Windows Hello) and EdDSA (some security keys). */
const SUPPORTED_ALGORITHMS = [-7, -257, -8];

export type StoredPasskey = {
  credentialId: string;
  address: string;
  publicKey: string;
  counter: number;
  transports: string[];
  rpId: string;
  label: string;
  deviceType: string | null;
  backedUp: boolean | null;
  createdAt: string;
  lastUsedAt: string | null;
};

export type PasskeyPurpose = "register" | "check";

export type StoredChallenge = {
  challenge: string;
  address: string;
  sessionHash: string;
  purpose: PasskeyPurpose;
  rpId: string;
  origin: string;
  label: string | null;
  expiresAt: Date;
};

/** Storage, kept behind an interface so the ceremonies can be tested without PostgreSQL. */
export interface PasskeyStore {
  readSession(token: string, address: string): Promise<{ passkeyVerified: boolean } | null>;
  markSessionVerified(token: string, address: string): Promise<boolean>;
  clearOtherSessionChecks(address: string, keepToken: string): Promise<void>;
  listPasskeys(address: string): Promise<StoredPasskey[]>;
  /** False when this device is already registered. */
  insertPasskey(passkey: StoredPasskey): Promise<boolean>;
  recordPasskeyUse(address: string, credentialId: string, counter: number): Promise<void>;
  /** Deletes the passkey only while the wallet keeps at least one other. False otherwise. */
  deletePasskeyKeepingOne(address: string, credentialId: string): Promise<boolean>;
  saveChallenge(challenge: StoredChallenge): Promise<void>;
  /** Removes and returns an unexpired challenge issued to this wallet and session for this purpose (single use). */
  takeChallenge(challenge: string, address: string, sessionHash: string, purpose: PasskeyPurpose): Promise<StoredChallenge | null>;
}

export async function initializeAdminPasskeys(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS admin_passkeys (
      credential_id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      public_key TEXT NOT NULL,
      counter BIGINT NOT NULL DEFAULT 0,
      transports TEXT[] NOT NULL DEFAULT '{}',
      rp_id TEXT NOT NULL,
      label TEXT NOT NULL,
      device_type TEXT,
      backed_up BOOLEAN,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ
    )
  `);
  await database.query("CREATE INDEX IF NOT EXISTS admin_passkeys_address_idx ON admin_passkeys (address)");
  await database.query(`
    CREATE TABLE IF NOT EXISTS admin_passkey_challenges (
      challenge TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      session_hash TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('register', 'check')),
      rp_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      label TEXT,
      expires_at TIMESTAMPTZ NOT NULL
    )
  `);
  await database.query("DELETE FROM admin_passkey_challenges WHERE expires_at <= NOW()");
}

type PasskeyRow = {
  credential_id: string; address: string; public_key: string; counter: string | number; transports: string[] | null;
  rp_id: string; label: string; device_type: string | null; backed_up: boolean | null;
  created_at: string | Date; last_used_at: string | Date | null;
};

function fromRow(row: PasskeyRow): StoredPasskey {
  return {
    credentialId: row.credential_id,
    address: row.address,
    publicKey: row.public_key,
    counter: Number(row.counter),
    transports: row.transports ?? [],
    rpId: row.rp_id,
    label: row.label,
    deviceType: row.device_type,
    backedUp: row.backed_up,
    createdAt: new Date(row.created_at).toISOString(),
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
  };
}

export const postgresPasskeyStore: PasskeyStore = {
  readSession: (token, address) => readWalletSession(token, address),
  markSessionVerified: (token, address) => markWalletSessionPasskeyVerified(token, address),
  clearOtherSessionChecks: (address, keepToken) => clearOtherWalletSessionPasskeyChecks(address, keepToken),
  async listPasskeys(address) {
    const result = await database.query<PasskeyRow>(
      "SELECT * FROM admin_passkeys WHERE address = $1 ORDER BY created_at",
      [address.toLowerCase()],
    );
    return result.rows.map(fromRow);
  },
  async insertPasskey(passkey) {
    const result = await database.query(
      `INSERT INTO admin_passkeys (credential_id, address, public_key, counter, transports, rp_id, label, device_type, backed_up)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (credential_id) DO NOTHING RETURNING 1`,
      [passkey.credentialId, passkey.address, passkey.publicKey, passkey.counter, passkey.transports, passkey.rpId,
        passkey.label, passkey.deviceType, passkey.backedUp],
    );
    return (result.rowCount ?? 0) === 1;
  },
  async recordPasskeyUse(address, credentialId, counter) {
    await database.query(
      "UPDATE admin_passkeys SET counter = $3, last_used_at = NOW() WHERE address = $1 AND credential_id = $2",
      [address.toLowerCase(), credentialId, counter],
    );
  },
  async deletePasskeyKeepingOne(address, credentialId) {
    // The wallet's rows are locked first, so two removals at once can never take away the last passkey.
    const result = await database.query(
      `WITH locked AS (SELECT credential_id FROM admin_passkeys WHERE address = $1 FOR UPDATE)
       DELETE FROM admin_passkeys
       WHERE address = $1 AND credential_id = $2 AND (SELECT COUNT(*) FROM locked) > 1
       RETURNING 1`,
      [address.toLowerCase(), credentialId],
    );
    return (result.rowCount ?? 0) === 1;
  },
  async saveChallenge(challenge) {
    await database.query("DELETE FROM admin_passkey_challenges WHERE expires_at <= NOW()");
    await database.query(
      `INSERT INTO admin_passkey_challenges (challenge, address, session_hash, purpose, rp_id, origin, label, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [challenge.challenge, challenge.address, challenge.sessionHash, challenge.purpose, challenge.rpId, challenge.origin,
        challenge.label, challenge.expiresAt],
    );
  },
  async takeChallenge(challenge, address, sessionHash, purpose) {
    const result = await database.query<{
      challenge: string; address: string; session_hash: string; purpose: PasskeyPurpose; rp_id: string; origin: string;
      label: string | null; expires_at: string | Date;
    }>(
      `DELETE FROM admin_passkey_challenges
       WHERE challenge = $1 AND address = $2 AND session_hash = $3 AND purpose = $4 AND expires_at > NOW()
       RETURNING *`,
      [challenge, address.toLowerCase(), sessionHash, purpose],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      challenge: row.challenge, address: row.address, sessionHash: row.session_hash, purpose: row.purpose,
      rpId: row.rp_id, origin: row.origin, label: row.label, expiresAt: new Date(row.expires_at),
    };
  },
};

/**
 * Which site the passkey belongs to. Passkeys are tied to a web address, so the browser's page address is used
 * (only one of the site's allowed addresses, see resolveSignInOrigin). ADMIN_PASSKEY_RP_ID can name the parent
 * domain (for example assetoracleapp.xyz) so one passkey works on all of its subdomains.
 */
export function passkeyRelyingParty(requestOrigin: string | undefined, env: NodeJS.ProcessEnv = process.env): { rpId: string; origin: string } {
  const url = resolveSignInOrigin(requestOrigin);
  const host = url.hostname.toLowerCase();
  const configured = env.ADMIN_PASSKEY_RP_ID?.trim().toLowerCase();
  const rpId = configured && (host === configured || host.endsWith(`.${configured}`)) ? configured : host;
  return { rpId, origin: url.origin };
}

export function cleanPasskeyLabel(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim() : "";
  return text.slice(0, LABEL_MAX_LENGTH) || "Device";
}

/** The challenge the browser signed, read from its clientDataJSON. The library still checks it against ours. */
function signedChallenge(response: { response?: { clientDataJSON?: unknown } }): string {
  try {
    const raw = response.response?.clientDataJSON;
    if (typeof raw !== "string") return "";
    const data = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof data.challenge === "string" ? data.challenge : "";
  } catch {
    return "";
  }
}

type Context = {
  address: string;
  token: string;
  /** The browser's Origin header. */
  origin: string | undefined;
  store?: PasskeyStore;
  env?: NodeJS.ProcessEnv;
  now?: number;
};

type Access = {
  role: PasskeyRole | null;
  passkeys: StoredPasskey[];
  sessionVerified: boolean;
  recoveryUntil: Date | null;
  canAdd: boolean;
  canRemove: boolean;
};

const SESSION_EXPIRED = "Wallet session expired. Verify your wallet again.";

async function access(context: Context): Promise<Access & { store: PasskeyStore }> {
  const store = context.store ?? postgresPasskeyStore;
  const session = await store.readSession(context.token, context.address);
  if (!session) throw new PublicError(401, SESSION_EXPIRED);
  const role = passkeyRoleFor(context.address, context.env);
  const passkeys = role ? await store.listPasskeys(context.address) : [];
  const recoveryUntil = passkeyRecoveryUntil(context.env, context.now);
  const sessionVerified = session.passkeyVerified;
  return {
    store,
    role,
    passkeys,
    sessionVerified,
    recoveryUntil,
    // The first passkey needs only the wallet. Later ones need a passkey check first, or the recovery window.
    canAdd: role !== null && passkeys.length < MAX_PASSKEYS_PER_WALLET && (passkeys.length === 0 || sessionVerified || recoveryUntil !== null),
    canRemove: role !== null && passkeys.length > 1 && (sessionVerified || recoveryUntil !== null),
  };
}

export type PasskeyStatus = {
  /** False when this wallet's sessions never need a passkey (not a covered admin wallet). */
  available: boolean;
  role: PasskeyRole | null;
  /** True once a passkey exists: every new sign-in then needs a passkey check. */
  required: boolean;
  sessionVerified: boolean;
  recoveryUntil: string | null;
  canAdd: boolean;
  canRemove: boolean;
  maxPasskeys: number;
  passkeys: Array<{ id: string; label: string; site: string; createdAt: string; lastUsedAt: string | null; synced: boolean | null }>;
};

export async function getPasskeyStatus(context: Context): Promise<PasskeyStatus> {
  const state = await access(context);
  return {
    available: state.role !== null,
    role: state.role,
    required: state.passkeys.length > 0,
    sessionVerified: state.sessionVerified,
    recoveryUntil: state.recoveryUntil?.toISOString() ?? null,
    canAdd: state.canAdd,
    canRemove: state.canRemove,
    maxPasskeys: MAX_PASSKEYS_PER_WALLET,
    passkeys: state.passkeys.map((passkey) => ({
      id: passkey.credentialId,
      label: passkey.label,
      site: passkey.rpId,
      createdAt: passkey.createdAt,
      lastUsedAt: passkey.lastUsedAt,
      synced: passkey.backedUp,
    })),
  };
}

function refuseAdd(state: Access): never {
  if (!state.role) throw new PublicError(403, "This wallet doesn't use a fingerprint check.");
  if (state.passkeys.length >= MAX_PASSKEYS_PER_WALLET) throw new PublicError(409, `You already have ${MAX_PASSKEYS_PER_WALLET} devices. Remove one first.`);
  throw new PublicError(403, "Confirm it's you with a device you already added before adding another.");
}

function userIdFor(address: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(`asset-oracle-admin:${address.toLowerCase()}`).digest());
}

export async function startPasskeyRegistration(context: Context & { label?: unknown }): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const state = await access(context);
  if (!state.canAdd) refuseAdd(state);
  const { rpId, origin } = passkeyRelyingParty(context.origin, context.env);
  const checksummed = getAddress(context.address);
  const options = await generateRegistrationOptions({
    rpName: "Asset Oracle admin",
    rpID: rpId,
    userName: `Asset Oracle ${checksummed.slice(0, 6)}…${checksummed.slice(-4)}`,
    userDisplayName: "Asset Oracle admin wallet",
    userID: userIdFor(context.address) as Parameters<typeof generateRegistrationOptions>[0]["userID"],
    attestationType: "none",
    timeout: PASSKEY_CHALLENGE_TTL_MS,
    // The same device can't be added twice.
    excludeCredentials: state.passkeys.filter((passkey) => passkey.rpId === rpId).map((passkey) => ({ id: passkey.credentialId, transports: passkey.transports })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
  });
  await state.store.saveChallenge({
    challenge: options.challenge,
    address: context.address.toLowerCase(),
    sessionHash: hashSessionToken(context.token),
    purpose: "register",
    rpId,
    origin,
    label: cleanPasskeyLabel(context.label),
    expiresAt: new Date((context.now ?? Date.now()) + PASSKEY_CHALLENGE_TTL_MS),
  });
  return options;
}

export async function finishPasskeyRegistration(context: Context & { response: RegistrationResponseJSON }): Promise<PasskeyStatus> {
  const state = await access(context);
  const challenge = await state.store.takeChallenge(signedChallenge(context.response), context.address.toLowerCase(), hashSessionToken(context.token), "register");
  if (!challenge) throw new PublicError(400, "That request expired. Press the button again.");
  // Checked again here: a passkey may have been added by another session in the meantime.
  if (!state.canAdd) refuseAdd(state);
  const { origin } = passkeyRelyingParty(context.origin, context.env);
  if (origin !== challenge.origin) throw new PublicError(400, "Finish adding the device on the same site address you started on.");

  let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verification = await verifyRegistrationResponse({
      response: context.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origin,
      expectedRPID: challenge.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    });
  } catch {
    throw new PublicError(400, "Your device's answer could not be checked. Try again.");
  }
  if (!verification.verified) throw new PublicError(400, "Your device's answer could not be checked. Try again.");

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const added = await state.store.insertPasskey({
    credentialId: credential.id,
    address: context.address.toLowerCase(),
    publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    counter: credential.counter,
    transports: credential.transports ?? [],
    rpId: challenge.rpId,
    label: challenge.label ?? "Device",
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
    createdAt: new Date(context.now ?? Date.now()).toISOString(),
    lastUsedAt: null,
  });
  if (!added) throw new PublicError(409, "This device is already added.");
  // Adding a device needed the fingerprint or face, so this session counts as checked.
  await state.store.markSessionVerified(context.token, context.address);
  console.log(`Admin passkey added for ${context.address.toLowerCase()} (${challenge.label ?? "Device"}, ${challenge.rpId}).`);
  return getPasskeyStatus(context);
}

export async function startPasskeyCheck(context: Context): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const state = await access(context);
  if (!state.role) throw new PublicError(403, "This wallet doesn't use a fingerprint check.");
  if (state.passkeys.length === 0) throw new PublicError(409, "Add a fingerprint first.");
  const { rpId, origin } = passkeyRelyingParty(context.origin, context.env);
  const usable = state.passkeys.filter((passkey) => passkey.rpId === rpId);
  if (usable.length === 0) {
    throw new PublicError(409, `Your devices were added on ${state.passkeys[0].rpId}. Open the admin page there to confirm it's you.`);
  }
  const options = await generateAuthenticationOptions({
    rpID: rpId,
    allowCredentials: usable.map((passkey) => ({ id: passkey.credentialId, transports: passkey.transports })),
    userVerification: "required",
    timeout: PASSKEY_CHALLENGE_TTL_MS,
  });
  await state.store.saveChallenge({
    challenge: options.challenge,
    address: context.address.toLowerCase(),
    sessionHash: hashSessionToken(context.token),
    purpose: "check",
    rpId,
    origin,
    label: null,
    expiresAt: new Date((context.now ?? Date.now()) + PASSKEY_CHALLENGE_TTL_MS),
  });
  return options;
}

export async function finishPasskeyCheck(context: Context & { response: AuthenticationResponseJSON }): Promise<PasskeyStatus> {
  const state = await access(context);
  const challenge = await state.store.takeChallenge(signedChallenge(context.response), context.address.toLowerCase(), hashSessionToken(context.token), "check");
  if (!challenge) throw new PublicError(400, "That request expired. Press the button again.");
  const { origin } = passkeyRelyingParty(context.origin, context.env);
  if (origin !== challenge.origin) throw new PublicError(400, "Confirm on the same site address you started on.");
  const passkey = state.passkeys.find((item) => item.credentialId === context.response.id && item.rpId === challenge.rpId);
  if (!passkey) throw new PublicError(400, "This device isn't one of your added devices.");

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response: context.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origin,
      expectedRPID: challenge.rpId,
      credential: {
        id: passkey.credentialId,
        publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")) as Parameters<typeof verifyAuthenticationResponse>[0]["credential"]["publicKey"],
        counter: passkey.counter,
        transports: passkey.transports,
      },
      requireUserVerification: true,
    });
  } catch {
    throw new PublicError(400, "Your device's answer could not be checked. Try again.");
  }
  if (!verification.verified) throw new PublicError(400, "Your device's answer could not be checked. Try again.");

  await state.store.recordPasskeyUse(context.address, passkey.credentialId, verification.authenticationInfo.newCounter);
  await state.store.markSessionVerified(context.token, context.address);
  return getPasskeyStatus(context);
}

export async function removePasskey(context: Context & { credentialId: string }): Promise<PasskeyStatus> {
  const state = await access(context);
  if (!state.role) throw new PublicError(403, "This wallet doesn't use a fingerprint check.");
  if (!state.passkeys.some((passkey) => passkey.credentialId === context.credentialId)) throw new PublicError(404, "That device isn't on your list.");
  if (state.passkeys.length <= 1) throw new PublicError(409, "Add another device before removing your last one, so you can't lock yourself out.");
  if (!state.canRemove) throw new PublicError(403, "Confirm it's you with a device you already added before removing one.");
  if (!await state.store.deletePasskeyKeepingOne(context.address, context.credentialId)) {
    throw new PublicError(409, "Add another device before removing your last one, so you can't lock yourself out.");
  }
  // A removed device may be lost or stolen: every other signed-in session must confirm again with a device that stays.
  await state.store.clearOtherSessionChecks(context.address, context.token);
  console.log(`Admin passkey removed for ${context.address.toLowerCase()}.`);
  return getPasskeyStatus(context);
}
