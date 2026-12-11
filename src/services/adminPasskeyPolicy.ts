import { isAddress } from "viem";
import { database } from "../config/database.js";
import { isAdminWallet, isMarketCreatorWallet, isRegionalCreatorWallet } from "./adminAuth.js";

/**
 * Who needs a passkey (fingerprint, face or device PIN) on top of their wallet before the server lets them act.
 *
 * Only the owner by default. ADMIN_PASSKEY_ROLES can widen it later (OWNER, MARKET_CREATOR, SUPPORT, comma-separated)
 * or switch it off ("none"). A covered wallet needs the check only once it has registered at least one passkey, so
 * nobody is locked out before they set it up. After that, every wallet session of that wallet must pass a passkey
 * check before any route that verifies the session accepts it.
 *
 * Contracts only check the wallet, so this protects the server's admin actions, not on-chain transactions.
 */
export type PasskeyRole = "OWNER" | "MARKET_CREATOR" | "SUPPORT";

const ROLE_NAMES: Record<string, PasskeyRole> = {
  OWNER: "OWNER",
  MARKET_CREATOR: "MARKET_CREATOR",
  SUPPORT: "SUPPORT",
  // The Support admin role keeps its old name in the wallet settings.
  REGIONAL_CREATOR: "SUPPORT",
};

export function passkeyRoles(env: NodeJS.ProcessEnv = process.env): Set<PasskeyRole> {
  const raw = env.ADMIN_PASSKEY_ROLES?.trim();
  if (!raw) return new Set(["OWNER"]);
  if (raw.toLowerCase() === "none") return new Set();
  const roles = new Set<PasskeyRole>();
  for (const name of raw.split(",").map((value) => value.trim().toUpperCase()).filter(Boolean)) {
    const role = ROLE_NAMES[name];
    if (role) roles.add(role);
    else console.warn(`ADMIN_PASSKEY_ROLES: unknown role "${name}" ignored.`);
  }
  return roles;
}

/** The admin role this wallet holds that needs a passkey, or null when its sessions never need one. */
export function passkeyRoleFor(address: string, env: NodeJS.ProcessEnv = process.env): PasskeyRole | null {
  if (!isAddress(address)) return null;
  const roles = passkeyRoles(env);
  // The owner is checked first: isMarketCreatorWallet is also true for the owner.
  if (isAdminWallet(address)) return roles.has("OWNER") ? "OWNER" : null;
  if (roles.has("MARKET_CREATOR") && isMarketCreatorWallet(address)) return "MARKET_CREATOR";
  if (roles.has("SUPPORT") && isRegionalCreatorWallet(address)) return "SUPPORT";
  return null;
}

/** A recovery window can be opened for at most this long, so a forgotten setting closes by itself. */
export const PASSKEY_RECOVERY_MAX_HOURS = 24;

/**
 * Recovery after losing every passkey: ADMIN_PASSKEY_RECOVERY_UNTIL set to a time (for example
 * 2026-12-12T20:00:00Z) at most 24 hours ahead. Until then the wallet alone may add a new passkey and remove old ones.
 * Opening it needs access to the server's settings, and using it still needs the wallet's signature, so neither a
 * stolen wallet nor a stolen settings login is enough by itself. A time further ahead, in the past or unreadable
 * leaves recovery closed.
 */
export function passkeyRecoveryUntil(env: NodeJS.ProcessEnv = process.env, now = Date.now()): Date | null {
  const raw = env.ADMIN_PASSKEY_RECOVERY_UNTIL?.trim();
  if (!raw) return null;
  const until = Date.parse(raw);
  if (!Number.isFinite(until) || until <= now || until - now > PASSKEY_RECOVERY_MAX_HOURS * 3_600_000) return null;
  return new Date(until);
}

/** An error whose message and code are meant for the user (the error handler passes them on). */
export class PublicError extends Error {
  readonly expose = true;
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = "PublicError";
  }
}

export const PASSKEY_REQUIRED_CODE = "PASSKEY_REQUIRED";

export class PasskeyRequiredError extends PublicError {
  constructor() {
    super(403, "Confirm it's you with your fingerprint or face on the admin page first.", PASSKEY_REQUIRED_CODE);
    this.name = "PasskeyRequiredError";
  }
}

export async function walletPasskeyCount(address: string): Promise<number> {
  const result = await database.query<{ count: number | string }>(
    "SELECT COUNT(*)::int AS count FROM admin_passkeys WHERE address = $1",
    [address.toLowerCase()],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Throws PasskeyRequiredError when this wallet must pass a passkey check first: its role is covered and it has at
 * least one passkey. Call it only for a session that has not passed a passkey check.
 */
export async function assertPasskeyNotNeeded(
  address: string,
  countPasskeys: (address: string) => Promise<number> = walletPasskeyCount,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!passkeyRoleFor(address, env)) return;
  if (await countPasskeys(address) > 0) throw new PasskeyRequiredError();
}
