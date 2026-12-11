import { database } from "../config/database.js";
import { initializeVerifyCallbacks } from "./verifyCallbackQueue.js";
import { newVerifyRequestId, OPEN_VERIFY_STATUSES, type VerifyRequestInput, type VerifyRequestRow, type VerifyStatus } from "./verifyRequests.js";

/** Asset Oracle Verify storage. Tables are created on startup, like the other stores. */
export async function initializeVerifyStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS verify_requests (
      id TEXT PRIMARY KEY,
      partner_wallet TEXT NOT NULL,
      api_key_id BIGINT,
      external_id TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      question TEXT NOT NULL,
      rules TEXT NOT NULL,
      category TEXT NOT NULL,
      sport TEXT,
      resolution_rule JSONB NOT NULL,
      resolve_after TIMESTAMPTZ NOT NULL,
      challenge_window_seconds INTEGER NOT NULL CHECK (challenge_window_seconds BETWEEN 3600 AND 604800),
      callback_url TEXT,
      status TEXT NOT NULL CHECK (status IN ('ACCEPTED','AWAITING_EVIDENCE','VOTING','PROPOSED','DISPUTED','FINAL','CANCELLED')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('YES','NO','INVALID')),
      evidence_hash TEXT,
      signature TEXT,
      status_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      proposed_at TIMESTAMPTZ,
      finalized_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ,
    )`);
  // Resolution phase columns (added after the first release, so existing tables gain them too).
  await database.query(`ALTER TABLE verify_requests ADD COLUMN IF NOT EXISTS evidence JSONB`);
  await database.query(`ALTER TABLE verify_requests ADD COLUMN IF NOT EXISTS evidence_attempts INTEGER NOT NULL DEFAULT 0`);
  await database.query(`ALTER TABLE verify_requests ADD COLUMN IF NOT EXISTS last_evidence_attempt_at TIMESTAMPTZ`);
  await database.query(`ALTER TABLE verify_requests ADD COLUMN IF NOT EXISTS last_evidence_error TEXT`);
  await database.query(`ALTER TABLE verify_requests ADD COLUMN IF NOT EXISTS voting_started_at TIMESTAMPTZ`);
  await database.query(`CREATE INDEX IF NOT EXISTS verify_requests_status_idx ON verify_requests (status, resolve_after)`);
  // External IDs are unique per partner AND chain, not globally across all EVM networks.
  await database.query("ALTER TABLE verify_requests DROP CONSTRAINT IF EXISTS verify_requests_partner_wallet_external_id_key");
  await database.query("CREATE UNIQUE INDEX IF NOT EXISTS verify_requests_partner_chain_external_unique ON verify_requests (partner_wallet, chain_id, external_id)");
  await database.query("CREATE INDEX IF NOT EXISTS verify_requests_partner_idx ON verify_requests (partner_wallet, chain_id, created_at DESC)");
  // Validator votes and disputes are written by the resolution phase; the tables exist from the start so the schema is stable.
  await database.query(`
    CREATE TABLE IF NOT EXISTS verify_votes (
      request_id TEXT NOT NULL REFERENCES verify_requests(id) ON DELETE CASCADE,
      round TEXT NOT NULL CHECK (round IN ('resolution','dispute')),
      validator_address TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('YES','NO','INVALID')),
      evidence_hash TEXT NOT NULL,
      source_url TEXT,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (request_id, round, validator_address)
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS verify_disputes (
      id BIGSERIAL PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE REFERENCES verify_requests(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      evidence_url TEXT,
      filed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ,
      decision TEXT CHECK (decision IS NULL OR decision IN ('YES','NO','INVALID'))
    )`);
  // Callbacks to partners (phase 3).
  await initializeVerifyCallbacks();
}

/** The wallet that owns an active API key, or null. */
export async function getApiKeyWallet(keyId: string): Promise<string | null> {
  if (!/^[0-9]{1,18}$/.test(keyId)) return null;
  const r = await database.query(`SELECT wallet_address FROM api_keys WHERE id=$1 AND revoked_at IS NULL`, [keyId]);
  return r.rows[0]?.wallet_address ?? null;
}

/** Columns that make up a VerifyRequestRow (never the partner wallet or key). */
export const VERIFY_COLUMNS = `id, external_id, status, question, rules, category, sport, resolution_rule, resolve_after, challenge_window_seconds,
  callback_url, outcome, evidence_hash, status_reason, chain_id, created_at, updated_at, proposed_at, finalized_at, cancelled_at, evidence`;
const COLUMNS = VERIFY_COLUMNS;

export type CreateVerifyResult =
  | { created: VerifyRequestRow }
  | { duplicate: true; id: string }
  | { limit: true; max: number };

/**
 * Stores an accepted request. One transaction with a lock on the partner, so the open-request limit holds even when
 * requests arrive together. The same externalId twice for one partner is refused with the existing request's ID.
 */
export async function createVerifyRequest(input: { wallet: string; keyId: string; maxOpen: number; chainId: number; request: VerifyRequestInput }): Promise<CreateVerifyResult> {
  const owner = input.wallet.toLowerCase();
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`verify:${owner}:${input.chainId}`]);
    const existing = await client.query(`SELECT id FROM verify_requests WHERE partner_wallet=$1 AND chain_id=$2 AND external_id=$3`, [owner, input.chainId, input.request.externalId]);
    if (existing.rows[0]) {
      await client.query("ROLLBACK");
      return { duplicate: true, id: existing.rows[0].id };
    }
    const open = await client.query(
      `SELECT COUNT(*)::int AS n FROM verify_requests WHERE partner_wallet=$1 AND chain_id=$2 AND status = ANY($3::text[])`, [owner, input.chainId, [...OPEN_VERIFY_STATUSES]]);
    if (open.rows[0].n >= input.maxOpen) {
      await client.query("ROLLBACK");
      return { limit: true, max: input.maxOpen };
    }
    const r = input.request;
    const inserted = await client.query(
      `INSERT INTO verify_requests (id, partner_wallet, api_key_id, external_id, chain_id, question, rules, category, sport,
         resolution_rule, resolve_after, challenge_window_seconds, callback_url, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ACCEPTED')
       RETURNING ${COLUMNS}`,
      [newVerifyRequestId(), owner, input.keyId, r.externalId, input.chainId, r.question, r.rules, r.category, r.sport,
        JSON.stringify(r.resolutionRule), r.resolveAfter, r.challengeWindowSeconds, r.callbackUrl],
    );
    await client.query("COMMIT");
    return { created: inserted.rows[0] as VerifyRequestRow };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** One of the partner's own requests; another partner's request reads as not found. */
export async function getVerifyRequest(wallet: string, id: string, chainId: number): Promise<VerifyRequestRow | null> {
  const r = await database.query(`SELECT ${COLUMNS} FROM verify_requests WHERE id=$1 AND partner_wallet=$2 AND chain_id=$3`, [id, wallet.toLowerCase(), chainId]);
  return (r.rows[0] as VerifyRequestRow | undefined) ?? null;
}

export async function listVerifyRequests(wallet: string, options: { status?: VerifyStatus; limit: number; chainId: number }): Promise<VerifyRequestRow[]> {
  const values: unknown[] = [wallet.toLowerCase(), options.chainId, options.limit];
  let filter = "";
  if (options.status) {
    values.push(options.status);
    filter = ` AND status=$4`;
  }
  const r = await database.query(
    `SELECT ${COLUMNS} FROM verify_requests WHERE partner_wallet=$1 AND chain_id=$2${filter} ORDER BY created_at DESC LIMIT $3`, values);
  return r.rows as VerifyRequestRow[];
}

/** Cancels a request that has not started evidence collection. */
export async function cancelVerifyRequest(wallet: string, id: string, chainId: number): Promise<VerifyRequestRow | "not_found" | "not_cancellable"> {
  const owner = wallet.toLowerCase();
  const r = await database.query(
    `UPDATE verify_requests SET status='CANCELLED', cancelled_at=NOW(), updated_at=NOW(), status_reason='Cancelled by the partner.'
     WHERE id=$1 AND partner_wallet=$2 AND chain_id=$3 AND status='ACCEPTED' RETURNING ${COLUMNS}`, [id, owner, chainId]);
  if (r.rows[0]) return r.rows[0] as VerifyRequestRow;
  const exists = await database.query(`SELECT 1 FROM verify_requests WHERE id=$1 AND partner_wallet=$2 AND chain_id=$3`, [id, owner, chainId]);
  return exists.rows[0] ? "not_cancellable" : "not_found";
}
