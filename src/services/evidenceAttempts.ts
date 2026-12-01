import { database } from "../config/database.js";
import { initializeMarketEvidenceStore } from "./marketEvidenceStore.js";
import { evidenceWindowEndsAt } from "../workers/marketEvidencePolicy.js";
import { currentContractCondition } from "./currentContract.js";
import { VALIDATOR_DECIDED_SQL_LIST } from "./validatorDecided.js";

let columnReady: Promise<void> | null = null;

/** Adds the "why did the last attempt fail" column the first time it is needed. Safe to run any number of times. */
export function ensureAttemptColumns(): Promise<void> {
  columnReady ??= initializeMarketEvidenceStore()
    .then(() => database.query(`ALTER TABLE market_data_collection_state ADD COLUMN IF NOT EXISTS last_error TEXT`))
    .then(() => undefined)
    .catch((error) => {
      columnReady = null;
      throw error;
    });
  return columnReady;
}

/** A short, safe reason: no links (they can carry keys) and no long provider text. */
export function safeReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unknown error";
  return raw.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 160) || "Provider returned no usable result.";
}

export async function recordAttemptFailure(proposalId: string, provider: string, reason: string): Promise<void> {
  await ensureAttemptColumns();
  await database.query(
    `UPDATE market_data_collection_state SET last_error = $3 WHERE proposal_id = $1 AND provider = $2`,
    [proposalId, provider, reason],
  );
}

export async function clearAttemptFailure(proposalId: string, provider: string): Promise<void> {
  await ensureAttemptColumns();
  await database.query(
    `UPDATE market_data_collection_state SET last_error = NULL WHERE proposal_id = $1 AND provider = $2`,
    [proposalId, provider],
  );
}

export type EvidenceStatus = {
  proposalId: string;
  hasEvidence: boolean;
  lastAttemptedAt: string | null;
  lastError: string | null;
  windowEndsAt: string;
};

/** Where every recent provider-backed market stands, for the owner's screen. */
export async function listEvidenceStatuses(): Promise<EvidenceStatus[]> {
  await ensureAttemptColumns();
  const result = await database.query(
    `SELECT p.id, p.category, p."resolvesAt", p."resolutionRule",
            s.last_attempted_at, s.last_error,
            (SELECT COUNT(*) FROM market_data_evidence e WHERE e.proposal_id = p.id)::int AS evidence_count
       FROM market_proposals p
       LEFT JOIN market_data_collection_state s
         ON s.proposal_id = p.id AND s.provider = lower(p."resolutionRule"->>'sourceId')
      WHERE p.status = 'APPROVED'
        AND ${currentContractCondition("p")}
        AND lower(p."resolutionRule"->>'sourceId') NOT IN ${VALIDATOR_DECIDED_SQL_LIST}
        AND p."resolvesAt" > NOW() - INTERVAL '7 days'
      ORDER BY p."resolvesAt" ASC
      LIMIT 300`,
  );
  return result.rows.map((row) => {
    const rule = typeof row.resolutionRule === "string" ? JSON.parse(row.resolutionRule) : row.resolutionRule;
    const windowEnd = evidenceWindowEndsAt({
      status: "APPROVED",
      category: row.category as string,
      resolvesAt: new Date(row.resolvesAt).toISOString(),
      resolutionRule: rule,
    });
    return {
      proposalId: row.id as string,
      hasEvidence: Number(row.evidence_count) > 0,
      lastAttemptedAt: row.last_attempted_at ? new Date(row.last_attempted_at).toISOString() : null,
      lastError: (row.last_error as string | null) ?? null,
      windowEndsAt: new Date(windowEnd).toISOString(),
    };
  });
}
