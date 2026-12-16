import { createHash, randomBytes } from "node:crypto";
import { database } from "../config/database.js";
import { API_PLANS, newExpiry, planOrFree, type ApiPlan, type ApiPlanName } from "./apiPlans.js";

/** The free plan (every wallet without an active paid plan). */
export const FREE_PLAN = API_PLANS.free;

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function generateApiKey(): { key: string; prefix: string } {
  // 32 random bytes (256 bits): still 128-bit strong against a quantum search (Grover). Older 24-byte keys keep working.
  const key = `ao_${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 10) };
}

export async function initializeApiKeyStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id BIGSERIAL PRIMARY KEY,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      plan TEXT NOT NULL DEFAULT 'free',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ
    )`);
  await database.query(`CREATE INDEX IF NOT EXISTS api_keys_wallet_idx ON api_keys (wallet_address)`);
  // Which version of the API Terms of Use the key was created under, and when (docs/api-terms.md on the site).
  await database.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS terms_version TEXT`);
  await database.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ`);
  // Paid plan purchases: one row per on-chain payment. A transaction can only ever be used once.
  await database.query(`
    CREATE TABLE IF NOT EXISTS api_plan_payments (
      id BIGSERIAL PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      plan TEXT NOT NULL,
      months INTEGER NOT NULL,
      chain_id INTEGER NOT NULL,
      tx_hash TEXT NOT NULL UNIQUE,
      token_address TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    )`);
  await database.query(`CREATE INDEX IF NOT EXISTS api_plan_payments_wallet_idx ON api_plan_payments (wallet_address, expires_at DESC)`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS api_key_usage (
      key_id BIGINT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (key_id, day)
    )`);
}

export type ApiKeyRecord = { id: string; prefix: string; label: string; plan: string; createdAt: string; revokedAt: string | null };

/** The wallet's current plan: its latest paid plan that has not ended, otherwise free. */
export async function getWalletPlan(wallet: string): Promise<{ plan: ApiPlan; expiresAt: string | null }> {
  const r = await database.query(
    `SELECT plan, expires_at FROM api_plan_payments WHERE wallet_address=$1 AND expires_at > NOW() ORDER BY expires_at DESC LIMIT 1`,
    [wallet.toLowerCase()],
  );
  const row = r.rows[0];
  return row ? { plan: planOrFree(row.plan), expiresAt: new Date(row.expires_at).toISOString() } : { plan: FREE_PLAN, expiresAt: null };
}

/**
 * Records a verified payment and returns the plan's new end. Done in one transaction with a lock on the wallet, so two
 * payments sent at once both count. A transaction hash that was already used is refused.
 */
export async function recordPlanPayment(input: {
  wallet: string; plan: ApiPlanName; months: number; chainId: number; txHash: string; tokenAddress: string; amountAtomic: string;
}): Promise<{ expiresAt: string } | { duplicate: true }> {
  const owner = input.wallet.toLowerCase();
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`api-plan:${owner}`]);
    const used = await client.query(`SELECT 1 FROM api_plan_payments WHERE tx_hash=$1`, [input.txHash.toLowerCase()]);
    if (used.rows[0]) { await client.query("ROLLBACK"); return { duplicate: true }; }
    const current = await client.query(
      `SELECT plan, expires_at FROM api_plan_payments WHERE wallet_address=$1 AND expires_at > NOW() ORDER BY expires_at DESC LIMIT 1`, [owner]);
    const now = Date.now();
    const expiresAt = newExpiry({
      now, months: input.months, plan: input.plan,
      current: current.rows[0] ? { plan: planOrFree(current.rows[0].plan).name, expiresAt: new Date(current.rows[0].expires_at).getTime() } : null,
    });
    await client.query(
      `INSERT INTO api_plan_payments (wallet_address, plan, months, chain_id, tx_hash, token_address, amount_atomic, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [owner, input.plan, input.months, input.chainId, input.txHash.toLowerCase(), input.tokenAddress.toLowerCase(), input.amountAtomic, new Date(expiresAt)],
    );
    await client.query("COMMIT");
    forgetCachedApiKeys();
    return { expiresAt: new Date(expiresAt).toISOString() };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Current API Terms of Use version (docs.assetoracleapp.xyz/developers/api-terms). A new key must be created under it. */
export const API_TERMS_VERSION = "v1";
export const API_TERMS_URL = "https://docs.assetoracleapp.xyz/developers/api-terms";

export async function createApiKey(wallet: string, label: string): Promise<{ key: string; record: ApiKeyRecord } | null> {
  const owner = wallet.toLowerCase();
  const { plan } = await getWalletPlan(owner);
  const active = await database.query(`SELECT COUNT(*)::int AS n FROM api_keys WHERE wallet_address=$1 AND revoked_at IS NULL`, [owner]);
  if (active.rows[0].n >= plan.maxKeysPerWallet) return null;
  const { key, prefix } = generateApiKey();
  const r = await database.query(
    `INSERT INTO api_keys (key_hash, prefix, wallet_address, label, terms_version, terms_accepted_at) VALUES ($1,$2,$3,$4,$5,NOW())
     RETURNING id, prefix, label, plan, created_at, revoked_at`,
    [hashApiKey(key), prefix, owner, label.slice(0, 60), API_TERMS_VERSION],
  );
  return { key, record: mapKey(r.rows[0]) };
}

function mapKey(row: any): ApiKeyRecord {
  return {
    id: String(row.id), prefix: row.prefix, label: row.label, plan: row.plan,
    createdAt: new Date(row.created_at).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
  };
}

export async function listApiKeys(wallet: string): Promise<(ApiKeyRecord & { usedToday: number })[]> {
  const r = await database.query(
    `SELECT k.id, k.prefix, k.label, k.plan, k.created_at, k.revoked_at, COALESCE(u.requests,0) AS used
     FROM api_keys k LEFT JOIN api_key_usage u ON u.key_id=k.id AND u.day=CURRENT_DATE
     WHERE k.wallet_address=$1 ORDER BY k.created_at DESC`, [wallet.toLowerCase()]);
  return r.rows.map((row: any) => ({ ...mapKey(row), usedToday: Number(row.used) }));
}

/** The calling key's own details, for GET /v1/me. */
export async function getApiKeyDetails(id: string): Promise<{ prefix: string; label: string; wallet: string; termsVersion: string | null; createdAt: string } | null> {
  if (!/^[0-9]{1,18}$/.test(id)) return null;
  const r = await database.query(`SELECT prefix, label, wallet_address, terms_version, created_at FROM api_keys WHERE id=$1`, [id]);
  const row = r.rows[0];
  return row ? { prefix: row.prefix, label: row.label, wallet: row.wallet_address, termsVersion: row.terms_version ?? null, createdAt: new Date(row.created_at).toISOString() } : null;
}

export async function revokeApiKey(wallet: string, id: string): Promise<boolean> {
  if (!/^[0-9]{1,18}$/.test(id)) return false;
  const r = await database.query(
    `UPDATE api_keys SET revoked_at=NOW() WHERE id=$1 AND wallet_address=$2 AND revoked_at IS NULL`, [id, wallet.toLowerCase()]);
  forgetCachedApiKeys();
  return (r.rowCount ?? 0) === 1;
}

const API_KEY_FORMAT = /^ao_[A-Za-z0-9_-]{20,64}$/;
export function isWellFormedApiKey(key: string): boolean {
  return API_KEY_FORMAT.test(key);
}

/**
 * A key's ID and plan are remembered for KEY_CACHE_MS, so a busy key costs one database write per request (its usage)
 * instead of two. A revoked key, or a plan change, takes effect within that time. Unknown keys are remembered too, so
 * guessing keys cannot load the database.
 */
const KEY_CACHE_MS = 30_000;
const KEY_CACHE_MAX = 10_000;
const keyCache = new Map<string, { expiresAt: number; id: string | null; wallet: string | null; plan: ApiPlan }>();

/** Forget a key's cached lookup at once (used when a key is revoked or a plan is bought). */
export function forgetCachedApiKeys(): void {
  keyCache.clear();
}

async function lookUpKey(hash: string): Promise<{ id: string | null; wallet: string | null; plan: ApiPlan }> {
  const now = Date.now();
  const cached = keyCache.get(hash);
  if (cached && cached.expiresAt > now) return cached;
  const k = await database.query(
    `SELECT k.id, k.wallet_address, (SELECT p.plan FROM api_plan_payments p WHERE p.wallet_address = k.wallet_address AND p.expires_at > NOW()
                   ORDER BY p.expires_at DESC LIMIT 1) AS plan
       FROM api_keys k WHERE k.key_hash=$1 AND k.revoked_at IS NULL`, [hash]);
  const entry = {
    expiresAt: now + KEY_CACHE_MS, id: k.rows[0] ? String(k.rows[0].id) : null,
    wallet: k.rows[0]?.wallet_address ? String(k.rows[0].wallet_address).toLowerCase() : null, plan: planOrFree(k.rows[0]?.plan),
  };
  if (keyCache.size >= KEY_CACHE_MAX) {
    for (const [key, value] of keyCache) if (value.expiresAt <= now) keyCache.delete(key);
    if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
  }
  keyCache.set(hash, entry);
  return entry;
}

/**
 * Looks up an active key and, unless it is over its plan's minute limit (minuteCount = requests already let through
 * this minute), counts this request against its wallet's plan for today.
 */
export async function useApiKey(key: string, options: { minuteCount?: number } = {}): Promise<
  | { ok: true; keyId: string; used: number; limit: number; plan: ApiPlan }
  | { ok: false; reason: "invalid" | "limit"; plan?: ApiPlan }
  | { ok: false; reason: "minute"; plan: ApiPlan }
> {
  if (!isWellFormedApiKey(key)) return { ok: false, reason: "invalid" };
  const { id, plan } = await lookUpKey(hashApiKey(key));
  if (!id) return { ok: false, reason: "invalid" };
  if ((options.minuteCount ?? 0) >= plan.perMinute) return { ok: false, reason: "minute", plan };
  const u = await database.query(
    `INSERT INTO api_key_usage (key_id, day, requests) VALUES ($1, CURRENT_DATE, 1)
     ON CONFLICT (key_id, day) DO UPDATE SET requests = api_key_usage.requests + 1
     RETURNING requests`, [id]);
  const used = Number(u.rows[0].requests);
  if (used > plan.dailyLimit) return { ok: false, reason: "limit", plan };
  return { ok: true, keyId: id, used, limit: plan.dailyLimit, plan };
}

/**
 * The wallet and plan behind an active key, without counting a request (the MCP connector counts only the calls it
 * charges for). null for a malformed, unknown or revoked key.
 */
export async function apiKeyOwner(key: string): Promise<{ keyId: string; wallet: string; plan: ApiPlan } | null> {
  if (!isWellFormedApiKey(key)) return null;
  const { id, wallet, plan } = await lookUpKey(hashApiKey(key));
  return id && wallet ? { keyId: id, wallet, plan } : null;
}
