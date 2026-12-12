import { createHash, randomBytes } from "node:crypto";
import { createPublicClient, getAddress, http, isAddress, verifyMessage } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getAllowedOrigins } from "../config/network.js";
import { createEvmPublicClient, getEvmChain } from "../config/chainRegistry.js";
import { assertPasskeyNotNeeded } from "./adminPasskeyPolicy.js";

/** How long a sign-in request stays valid. 30 minutes, so a multi-approval wallet (MPCVault 2-of-3) has time to collect its approvals. Each request is single-use and tied to one wallet. */
const NONCE_TTL_MS = 30 * 60_000;
/**
 * Deep security audit (12 Dec 2026), D13: at most this many open sign-in requests per wallet. A new one removes the
 * oldest beyond this, so the table can't be filled for one address; the newest ones (the person's own, when they retry)
 * always stay usable.
 */
export const MAX_OPEN_NONCES_PER_ADDRESS = 10;
/** A session that is not used for this long expires. */
const SESSION_IDLE_DAYS = 7;
/** A session can never live longer than this, however often it is used. */
const SESSION_MAX_AGE_DAYS = 30;
/** Owner, validator and creator sessions (admin powers in the app) last at most 12 hours, then sign in again. */
export const PRIVILEGED_SESSION_HOURS = 12;

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function initializeWalletAuth(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS wallet_sessions (
      token_hash TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await database.query("UPDATE wallet_sessions SET expires_at = NOW() + INTERVAL '7 days' WHERE expires_at IS NULL");
  await database.query("ALTER TABLE wallet_sessions ALTER COLUMN expires_at SET DEFAULT (NOW() + INTERVAL '7 days')");
  await database.query("ALTER TABLE wallet_sessions ALTER COLUMN expires_at SET NOT NULL");
  await database.query("CREATE INDEX IF NOT EXISTS wallet_sessions_address_idx ON wallet_sessions (address)");
  // Set for privileged sessions: their idle and maximum life in hours (normal sessions: NULL, days below).
  await database.query("ALTER TABLE wallet_sessions ADD COLUMN IF NOT EXISTS max_hours INTEGER");
  await database.query("ALTER TABLE wallet_sessions ADD COLUMN IF NOT EXISTS chain_id INTEGER");
  // When this session passed a passkey (fingerprint or face) check. Admin wallets with a passkey need it.
  await database.query("ALTER TABLE wallet_sessions ADD COLUMN IF NOT EXISTS passkey_verified_at TIMESTAMPTZ");

  await database.query(`
    CREATE TABLE IF NOT EXISTS wallet_auth_nonces (
      address TEXT NOT NULL,
      nonce TEXT NOT NULL,
      "expiresAt" TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (address, nonce)
    )
  `);
  // The exact sign-in message is stored with its nonce, so the server verifies the
  // message it issued rather than rebuilding it from user input.
  await database.query("ALTER TABLE wallet_auth_nonces ADD COLUMN IF NOT EXISTS message TEXT");

  // Upgrade databases created with the previous address-only primary key. This runs only
  // when the old key is still present, so a normal restart takes no table lock.
  await database.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indrelid = 'wallet_auth_nonces'::regclass AND indisprimary AND indnatts = 2
      ) THEN
        PERFORM pg_advisory_xact_lock(hashtext('asset_oracle_wallet_auth_nonces_pk_migration'));
        ALTER TABLE wallet_auth_nonces DROP CONSTRAINT IF EXISTS wallet_auth_nonces_pkey;
        ALTER TABLE wallet_auth_nonces ADD CONSTRAINT wallet_auth_nonces_pkey PRIMARY KEY (address, nonce);
      END IF;
    END $$;
  `);

  await pruneExpiredWalletAuth();
}

/** Remove expired nonces and sessions for every wallet. Safe to call at any time. */
export async function pruneExpiredWalletAuth(): Promise<void> {
  await database.query(`DELETE FROM wallet_auth_nonces WHERE "expiresAt" <= NOW()`);
  await database.query("DELETE FROM wallet_sessions WHERE expires_at <= NOW()");
}

/**
 * The domain and URI the user is signing in to. The browser's Origin header is used only when it
 * is one of the allowed frontend origins (CORS has already rejected the others); otherwise the
 * first configured frontend origin is used. Wallets compare this domain with the page asking for
 * the signature and warn the user when they differ, which defeats sign-in phishing pages.
 */
export function resolveSignInOrigin(requestOrigin: string | undefined): URL {
  const allowed = [...getAllowedOrigins()];
  const candidate = requestOrigin?.trim().replace(/\/$/, "");
  const chosen = candidate && allowed.includes(candidate) ? candidate : allowed[0] ?? "http://localhost:5173";
  return new URL(chosen);
}

/** EIP-4361 (Sign-In with Ethereum) message, so wallets show it as a sign-in request. */
export function buildSignInMessage(input: {
  address: string;
  origin: URL;
  chainId: number;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}): string {
  return [
    `${input.origin.host} wants you to sign in with your Ethereum account:`,
    getAddress(input.address),
    "",
    "Sign in to Asset Oracle. This request will not trigger a blockchain transaction or cost any gas.",
    "",
    `URI: ${input.origin.origin}`,
    "Version: 1",
    `Chain ID: ${input.chainId}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt.toISOString()}`,
    `Expiration Time: ${input.expiresAt.toISOString()}`,
  ].join("\n");
}

/** Create a single-use nonce and the exact message the wallet must sign. */
export async function createWalletNonce(
  address: string,
  requestOrigin?: string,
  chainId = NETWORK.chainId,
): Promise<{ nonce: string; message: string }> {
  if (!isAddress(address)) throw new Error("A valid wallet address is required.");
  if (!getEvmChain(chainId)) throw new Error(`Unsupported or disabled wallet sign-in chainId ${chainId}.`);
  const normalized = address.toLowerCase();
  const nonce = randomBytes(32).toString("hex");
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + NONCE_TTL_MS);
  const message = buildSignInMessage({
    address,
    origin: resolveSignInOrigin(requestOrigin),
    chainId,
    nonce,
    issuedAt,
    expiresAt,
  });

  await database.query(
    `DELETE FROM wallet_auth_nonces WHERE address = $1 AND "expiresAt" <= NOW()`,
    [normalized],
  );
  await database.query(
    `INSERT INTO wallet_auth_nonces (address, nonce, "expiresAt", message) VALUES ($1, $2, $3, $4)`,
    [normalized, nonce, expiresAt, message],
  );
  await database.query(
    `DELETE FROM wallet_auth_nonces WHERE address = $1 AND nonce NOT IN (
       SELECT nonce FROM wallet_auth_nonces WHERE address = $1 ORDER BY "expiresAt" DESC, nonce LIMIT $2)`,
    [normalized, MAX_OPEN_NONCES_PER_ADDRESS],
  );

  return { nonce, message };
}

export async function verifyWalletSignature(
  address: string,
  signature: `0x${string}`,
  message: string,
  expectedChainId?: number,
): Promise<boolean> {
  if (!isAddress(address) || typeof message !== "string" || message.length > 2000) return false;
  const normalized = address.toLowerCase();

  const nonce = /\nNonce: ([0-9a-f]{64})\n/.exec(message)?.[1];
  const chainId = Number(/\nChain ID: ([0-9]+)\n/.exec(message)?.[1]);
  if (!nonce || !Number.isSafeInteger(chainId) || chainId <= 0 || !getEvmChain(chainId)) return false;
  if (expectedChainId !== undefined && expectedChainId !== chainId) return false;

  const result = await database.query<{ nonce: string; expiresAt: string | Date; message: string | null }>(
    `SELECT nonce, "expiresAt", message FROM wallet_auth_nonces WHERE address = $1 AND nonce = $2`,
    [normalized, nonce],
  );
  const record = result.rows[0];
  if (!record || !record.message || new Date(record.expiresAt).getTime() <= Date.now()) return false;
  // Only the exact message this server issued for this wallet is accepted.
  if (message !== record.message) return false;

  let valid = false;
  try {
    valid = await verifyMessage({ address: getAddress(address), message, signature });
  } catch {
    valid = false;
  }
  // Smart-contract wallets (a Safe, some MPC wallets) sign through their contract (EIP-1271): ask the chain.
  if (!valid) valid = await verifyContractWalletSignature(getAddress(address), message, signature, chainId);
  if (!valid) return false;

  // Consume the nonce. A concurrent second use of the same signature loses this race.
  const consumed = await database.query(
    `DELETE FROM wallet_auth_nonces WHERE address = $1 AND nonce = $2 AND "expiresAt" > NOW()`,
    [normalized, record.nonce],
  );
  return (consumed.rowCount ?? 0) === 1;
}

/** EIP-1271 / EIP-6492 check through the chain, only for an address that is a contract. Never throws. */
async function verifyContractWalletSignature(address: `0x${string}`, message: string, signature: `0x${string}`, chainId: number): Promise<boolean> {
  // WALLET_AUTH_CONTRACT_WALLETS=false turns the on-chain check off (tests; or an RPC outage at sign-in).
  if (process.env.WALLET_AUTH_CONTRACT_WALLETS?.trim().toLowerCase() === "false") return false;
  try {
    const client = createEvmPublicClient(chainId);
    const code = await client.getCode({ address });
    if (!code || code === "0x") return false;
    return await client.verifyMessage({ address, message, signature });
  } catch {
    return false;
  }
}

/**
 * Issue an opaque session after a one-time wallet signature. A privileged wallet (owner, validator, market or
 * Regional creator) gets a session of at most PRIVILEGED_SESSION_HOURS; everyone else keeps the normal days.
 */
export async function createWalletSession(address: string, options: { privileged?: boolean; chainId?: number } = {}): Promise<{ token: string; expiresAt: string }> {
  const normalized = address.toLowerCase();
  const token = randomBytes(32).toString("base64url");
  const created = options.privileged
    ? await database.query<{ expires_at: string | Date }>(
      `INSERT INTO wallet_sessions (token_hash, address, expires_at, max_hours, chain_id)
       VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 hour'), $3, $4)
       RETURNING expires_at`,
      [hashSessionToken(token), normalized, PRIVILEGED_SESSION_HOURS, options.chainId ?? NETWORK.chainId],
    )
    : await database.query<{ expires_at: string | Date }>(
      `INSERT INTO wallet_sessions (token_hash, address, expires_at, chain_id)
       VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 day'), $4)
       RETURNING expires_at`,
      [hashSessionToken(token), normalized, SESSION_IDLE_DAYS, options.chainId ?? NETWORK.chainId],
    );
  return { token, expiresAt: new Date(created.rows[0].expires_at).toISOString() };
}

/**
 * Read a session by its token and the wallet it was issued to, and extend its idle expiry (never past its maximum
 * age). Returns null when it is missing, expired or for another wallet or chain. This checks the wallet only: routes
 * use verifyWalletSession, which also enforces the passkey check. Only the passkey routes call this directly.
 */
export async function readWalletSession(token: string, address: string, expectedChainId?: number): Promise<{ passkeyVerified: boolean } | null> {
  if (!token || !address || !isAddress(address)) return null;
  const result = await database.query<{ passkey_verified: boolean | null }>(
    `UPDATE wallet_sessions
     SET expires_at = CASE WHEN max_hours IS NULL
       THEN LEAST(NOW() + ($3 * INTERVAL '1 day'), created_at + ($4 * INTERVAL '1 day'))
       ELSE created_at + (max_hours * INTERVAL '1 hour') END
     WHERE token_hash = $1 AND address = $2 AND ($5::integer IS NULL OR chain_id IS NULL OR chain_id = $5) AND expires_at > NOW()
       AND created_at > NOW() - CASE WHEN max_hours IS NULL THEN ($4 * INTERVAL '1 day') ELSE (max_hours * INTERVAL '1 hour') END
     RETURNING (passkey_verified_at IS NOT NULL) AS passkey_verified`,
    [hashSessionToken(token), address.toLowerCase(), SESSION_IDLE_DAYS, SESSION_MAX_AGE_DAYS, expectedChainId ?? null],
  );
  if ((result.rowCount ?? 0) !== 1) return null;
  return { passkeyVerified: result.rows[0]?.passkey_verified === true };
}

/**
 * Verify a session against both its token and the wallet it was issued to. Each use extends the
 * idle expiry, but never past the session's maximum age.
 *
 * An admin wallet that has registered a passkey also needs this session to have passed a passkey check: otherwise
 * this throws PasskeyRequiredError (403, code PASSKEY_REQUIRED), which the error handler passes to the site.
 */
export async function verifyWalletSession(token: string, address: string, expectedChainId?: number): Promise<boolean> {
  const session = await readWalletSession(token, address, expectedChainId);
  if (!session) return false;
  if (!session.passkeyVerified) await assertPasskeyNotNeeded(address);
  return true;
}

/** Record that this session passed a passkey check. Returns whether the session was found. */
export async function markWalletSessionPasskeyVerified(token: string, address: string): Promise<boolean> {
  if (!token || !address) return false;
  const result = await database.query(
    "UPDATE wallet_sessions SET passkey_verified_at = NOW() WHERE token_hash = $1 AND address = $2 AND expires_at > NOW() RETURNING 1",
    [hashSessionToken(token), address.toLowerCase()],
  );
  return (result.rowCount ?? 0) === 1;
}

/** After a passkey is removed, every other session of that wallet must pass a passkey check again. */
export async function clearOtherWalletSessionPasskeyChecks(address: string, keepToken: string): Promise<void> {
  await database.query(
    "UPDATE wallet_sessions SET passkey_verified_at = NULL WHERE address = $1 AND token_hash <> $2 AND passkey_verified_at IS NOT NULL",
    [address.toLowerCase(), hashSessionToken(keepToken)],
  );
}

/**
 * Logout. Works after expiry: the bearer token proves possession and the address binds the
 * deletion to the owning wallet. Returns whether a session was removed.
 */
export async function revokeWalletSession(token: string, address: string): Promise<boolean> {
  if (!token || !address) return false;
  const result = await database.query(
    "DELETE FROM wallet_sessions WHERE token_hash = $1 AND address = $2 RETURNING 1",
    [hashSessionToken(token), address.toLowerCase()],
  );
  return (result.rowCount ?? 0) === 1;
}

/** Shared bearer-token reader for every route that accepts a wallet session. */
export function bearerToken(header: string | undefined): string {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1] ?? "";
}
