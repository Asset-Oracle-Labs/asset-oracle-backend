import { createHash, randomBytes } from "node:crypto";
import { database } from "../config/database.js";

/** Free testnet plan. Nobody is charged until mainnet; paid plans arrive then. */
export const FREE_PLAN = { name: "free", dailyLimit: 5000, perMinute: 60, maxKeysPerWallet: 5 } as const;

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function generateApiKey(): { key: string; prefix: string } {
  const key = `ao_${randomBytes(24).toString("base64url")}`;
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
  await database.query(`
    CREATE TABLE IF NOT EXISTS api_key_usage (
      key_id BIGINT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (key_id, day)
    )`);
}

export type ApiKeyRecord = { id: string; prefix: string; label: string; plan: string; createdAt: string; revokedAt: string | null };

export async function createApiKey(wallet: string, label: string): Promise<{ key: string; record: ApiKeyRecord } | null> {
  const owner = wallet.toLowerCase();
  const active = await database.query(`SELECT COUNT(*)::int AS n FROM api_keys WHERE wallet_address=$1 AND revoked_at IS NULL`, [owner]);
  if (active.rows[0].n >= FREE_PLAN.maxKeysPerWallet) return null;
  const { key, prefix } = generateApiKey();
  const r = await database.query(
    `INSERT INTO api_keys (key_hash, prefix, wallet_address, label) VALUES ($1,$2,$3,$4)
     RETURNING id, prefix, label, plan, created_at, revoked_at`,
    [hashApiKey(key), prefix, owner, label.slice(0, 60)],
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

export async function revokeApiKey(wallet: string, id: string): Promise<boolean> {
  if (!/^[0-9]{1,18}$/.test(id)) return false;
  const r = await database.query(
    `UPDATE api_keys SET revoked_at=NOW() WHERE id=$1 AND wallet_address=$2 AND revoked_at IS NULL`, [id, wallet.toLowerCase()]);
  return (r.rowCount ?? 0) === 1;
}

/** Looks up an active key and counts this request against today's allowance in one step. */
export async function useApiKey(key: string): Promise<{ ok: true; keyId: string; used: number; limit: number } | { ok: false; reason: "invalid" | "limit" }> {
  if (!/^ao_[A-Za-z0-9_-]{20,64}$/.test(key)) return { ok: false, reason: "invalid" };
  const k = await database.query(`SELECT id FROM api_keys WHERE key_hash=$1 AND revoked_at IS NULL`, [hashApiKey(key)]);
  if (!k.rows[0]) return { ok: false, reason: "invalid" };
  const id = k.rows[0].id;
  const u = await database.query(
    `INSERT INTO api_key_usage (key_id, day, requests) VALUES ($1, CURRENT_DATE, 1)
     ON CONFLICT (key_id, day) DO UPDATE SET requests = api_key_usage.requests + 1
     RETURNING requests`, [id]);
  const used = Number(u.rows[0].requests);
  if (used > FREE_PLAN.dailyLimit) return { ok: false, reason: "limit" };
  return { ok: true, keyId: String(id), used, limit: FREE_PLAN.dailyLimit };
}
