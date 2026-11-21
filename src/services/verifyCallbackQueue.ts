import { database } from "../config/database.js";
import type { CallbackEvent } from "./verifyAttestation.js";

/** Asset Oracle Verify: the callback queue (table and queueing). No other Verify imports, so stores can use it freely. */
type Queryable ={ query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }> };

export async function initializeVerifyCallbacks(db: Queryable = database): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS verify_callbacks (
      id BIGSERIAL PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES verify_requests(id) ON DELETE CASCADE,
      event TEXT NOT NULL CHECK (event IN ('result.proposed','result.disputed','result.final')),
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      delivered_at TIMESTAMPTZ,
      gave_up_at TIMESTAMPTZ,
      last_status INTEGER,
      last_error TEXT
    )`);
  await db.query(`CREATE INDEX IF NOT EXISTS verify_callbacks_due_idx ON verify_callbacks (next_attempt_at) WHERE delivered_at IS NULL AND gave_up_at IS NULL`);
}

/**
 * Queues a callback for a request that has a callback URL (no-op otherwise). The dedupe key makes queueing the same
 * event twice harmless; a new proposal after a dispute has a new proposed time, so it gets its own callback.
 */
export async function queueCallback(db: Queryable, requestId: string, event: CallbackEvent): Promise<void> {
  await db.query(
    `INSERT INTO verify_callbacks (request_id, event, dedupe_key)
     SELECT id, $2, id || ':' || $2 || ':' || COALESCE(to_char(proposed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '')
     FROM verify_requests WHERE id=$1 AND callback_url IS NOT NULL
     ON CONFLICT (dedupe_key) DO NOTHING`, [requestId, event]);
}

export async function queueCallbacks(requestIds: string[], event: CallbackEvent): Promise<void> {
  for (const id of requestIds) await queueCallback(database, id, event);
}

