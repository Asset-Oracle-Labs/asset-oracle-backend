import { randomUUID } from "node:crypto";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { canonicalEvidencePayload, evidenceFingerprint } from "./evidenceFingerprint.js";
import type { StoredMarketEvidence } from "./marketEvidenceStore.js";
import { evaluateResolutionRule, isHistoricalObservationAligned, type ResolutionComparison } from "./marketResolutionValidation.js";
export { evaluateResolutionRule, isHistoricalObservationAligned } from "./marketResolutionValidation.js";

export type ResolutionRecommendation = {
  proposalId: string;
  chainId: number;
  managerAddress: string;
  evidenceId: string;
  provider: string;
  sourceUrl: string;
  retrievedAt: string;
  metric: string;
  observedValue: number;
  comparison: ResolutionComparison;
  targetValue: number;
  proposedOutcome: "YES" | "NO";
  evidenceHash: string;
  contentHash: string;
  /** The exact text the evidence fingerprint is the hash of (empty for older records). */
  evidencePayload: string;
  status: "PENDING_VALIDATORS" | "CONFIRMED" | "REJECTED" | "SUPERSEDED";
  createdAt: string;
};

export async function initializeMarketResolutionVerificationStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_resolution_recommendations (
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      evidence_id UUID NOT NULL REFERENCES market_data_evidence(id) ON DELETE RESTRICT,
      provider TEXT NOT NULL,
      source_url TEXT NOT NULL,
      retrieved_at TIMESTAMPTZ NOT NULL,
      metric TEXT NOT NULL,
      observed_value DOUBLE PRECISION NOT NULL,
      comparison TEXT NOT NULL CHECK (comparison IN ('ABOVE', 'AT_LEAST', 'BELOW', 'EQUALS')),
      target_value DOUBLE PRECISION NOT NULL,
      proposed_outcome TEXT NOT NULL CHECK (proposed_outcome IN ('YES', 'NO')),
      evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^0x[a-f0-9]{64}$'),
      content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
      status TEXT NOT NULL DEFAULT 'PENDING_VALIDATORS'
        CHECK (status IN ('PENDING_VALIDATORS', 'CONFIRMED', 'REJECTED', 'SUPERSEDED')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query("ALTER TABLE market_resolution_recommendations ADD COLUMN IF NOT EXISTS content_hash TEXT");
  await database.query("ALTER TABLE market_resolution_recommendations ADD COLUMN IF NOT EXISTS chain_id INTEGER");
  await database.query("ALTER TABLE market_resolution_recommendations ADD COLUMN IF NOT EXISTS manager_address TEXT");
  await database.query("UPDATE market_resolution_recommendations r SET chain_id=COALESCE(r.chain_id,p.onchain_chain_id,$1), manager_address=COALESCE(r.manager_address,p.onchain_manager_address,$2) FROM market_proposals p WHERE p.id=r.proposal_id AND (r.chain_id IS NULL OR r.manager_address IS NULL)", [NETWORK.chainId, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS.toLowerCase()]);
  await database.query("ALTER TABLE market_resolution_recommendations ALTER COLUMN chain_id SET NOT NULL");
  await database.query("ALTER TABLE market_resolution_recommendations ALTER COLUMN manager_address SET NOT NULL");
  await database.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'market_resolution_recommendations'::regclass
          AND contype = 'p' AND pg_get_constraintdef(oid) = 'PRIMARY KEY (proposal_id)'
      ) THEN
        ALTER TABLE market_resolution_recommendations DROP CONSTRAINT market_resolution_recommendations_pkey;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'market_resolution_recommendations'::regclass
          AND contype = 'p' AND pg_get_constraintdef(oid) = 'PRIMARY KEY (proposal_id, chain_id, manager_address)'
      ) THEN
        ALTER TABLE market_resolution_recommendations ADD CONSTRAINT market_resolution_recommendations_pkey PRIMARY KEY (proposal_id, chain_id, manager_address);
      END IF;
    END $$;
  `);
  // Keep prior recommendation versions immutable when a demonstrably misaligned,
  // still-unreviewed recommendation is safely revalidated.
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_resolution_recommendation_history (
      id UUID PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      evidence_id UUID NOT NULL REFERENCES market_data_evidence(id) ON DELETE RESTRICT,
      provider TEXT NOT NULL, source_url TEXT NOT NULL, retrieved_at TIMESTAMPTZ NOT NULL,
      metric TEXT NOT NULL, observed_value DOUBLE PRECISION NOT NULL,
      comparison TEXT NOT NULL, target_value DOUBLE PRECISION NOT NULL,
      proposed_outcome TEXT NOT NULL, evidence_hash TEXT NOT NULL, content_hash TEXT NOT NULL,
      status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query("ALTER TABLE market_resolution_recommendation_history ADD COLUMN IF NOT EXISTS chain_id INTEGER");
  await database.query("ALTER TABLE market_resolution_recommendation_history ADD COLUMN IF NOT EXISTS manager_address TEXT");
  await database.query("UPDATE market_resolution_recommendation_history h SET chain_id=COALESCE(h.chain_id,p.onchain_chain_id,$1), manager_address=COALESCE(h.manager_address,p.onchain_manager_address,$2) FROM market_proposals p WHERE p.id=h.proposal_id AND (h.chain_id IS NULL OR h.manager_address IS NULL)", [NETWORK.chainId, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS.toLowerCase()]);
  await database.query("ALTER TABLE market_resolution_recommendation_history ALTER COLUMN chain_id SET NOT NULL");
  await database.query("ALTER TABLE market_resolution_recommendation_history ALTER COLUMN manager_address SET NOT NULL");
}

function numericValue(value: unknown): number {
  const candidate = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value)
    : typeof value === "object" && value !== null && "value" in value
      ? Number((value as { value: unknown }).value) : NaN;
  if (!Number.isFinite(candidate)) {
    throw new Error("Provider response did not contain a finite numeric value for the configured resolution metric.");
  }
  return candidate;
}

/** True only when stored CoinGecko/GDELT evidence proves it used the configured observation time. */
export async function isRecommendationAlignedWithObservationTime(proposalId: string, provider: string, observationTime: string, chainId: number, managerAddress: string): Promise<boolean> {
  const result = await database.query(`
    SELECT e.raw_data FROM market_resolution_recommendations r
    INNER JOIN market_data_evidence e ON e.id = r.evidence_id
    WHERE r.proposal_id = $1 AND lower(r.provider) = $2 AND r.chain_id = $3 AND lower(r.manager_address) = lower($4)
  `, [proposalId, provider.trim().toLowerCase(), chainId, managerAddress]);
  return isHistoricalObservationAligned(provider, observationTime, result.rows[0]?.raw_data);
}

export async function saveResolutionRecommendation(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
  marketId: string;
  evidence: StoredMarketEvidence;
  comparison: ResolutionRecommendation["comparison"];
  targetValue: number;
}): Promise<ResolutionRecommendation> {
  const observedValue = numericValue(input.evidence.normalizedValue);
  const proposedOutcome = evaluateResolutionRule(observedValue, input.comparison, input.targetValue);
  // Fingerprint the data itself, not just the link (pre-mainnet audit AO-05).
  const evidenceHash = evidenceFingerprint({
    provider: input.evidence.provider,
    sourceUrl: input.evidence.sourceUrl,
    retrievedAt: input.evidence.retrievedAt,
    metric: input.evidence.metric,
    observedValue,
    comparison: input.comparison,
    targetValue: input.targetValue,
    proposedOutcome,
    contentHash: input.evidence.contentHash,
  });
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query(`
      SELECT r.*, e.verification_status
      FROM market_resolution_recommendations r
      INNER JOIN market_data_evidence e ON e.id = r.evidence_id
      WHERE r.proposal_id = $1 AND r.chain_id = $2 AND lower(r.manager_address) = lower($3)
      FOR UPDATE OF r, e
    `, [input.proposalId, input.chainId, input.managerAddress]);

    if (existing.rows[0]) {
      const previous = existing.rows[0];
      if (previous.evidence_id === input.evidence.id) {
        await client.query("COMMIT");
        return mapRecommendation(previous);
      }
      if (previous.status !== "PENDING_VALIDATORS" || previous.verification_status !== "UNREVIEWED") {
        throw new Error("Existing recommendation is not eligible for automatic revalidation because it is no longer pending or its evidence has a final review.");
      }
      const reviews = await client.query(
        "SELECT 1 FROM market_data_evidence_reviews WHERE evidence_id = $1 LIMIT 1",
        [previous.evidence_id],
      );
      if (reviews.rows.length) {
        throw new Error("Existing recommendation cannot be revalidated after validator review has begun.");
      }
      const onchainVotes = await client.query(`
        SELECT 1 FROM validator_source_links v
        WHERE v.chain_id = $1 AND lower(v.manager_address) = lower($2) AND v.market_id = $3
        LIMIT 1
      `, [input.chainId, input.managerAddress, input.marketId]);
      if (onchainVotes.rows.length) {
        throw new Error("Existing recommendation cannot be revalidated after on-chain validator voting has begun.");
      }

      await client.query(`
        INSERT INTO market_resolution_recommendation_history
          (id, proposal_id, chain_id, manager_address, evidence_id, provider, source_url, retrieved_at, metric,
           observed_value, comparison, target_value, proposed_outcome, evidence_hash,
           content_hash, status, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      `, [randomUUID(), previous.proposal_id, input.chainId, input.managerAddress.toLowerCase(), previous.evidence_id, previous.provider,
        previous.source_url, previous.retrieved_at, previous.metric, previous.observed_value,
        previous.comparison, previous.target_value, previous.proposed_outcome, previous.evidence_hash,
        previous.content_hash ?? "", "SUPERSEDED", previous.created_at]);

      const updated = await client.query(`
        UPDATE market_resolution_recommendations SET
          evidence_id=$2, provider=$3, source_url=$4, retrieved_at=$5, metric=$6,
          observed_value=$7, comparison=$8, target_value=$9, proposed_outcome=$10,
          evidence_hash=$11, content_hash=$12, status='PENDING_VALIDATORS', created_at=NOW()
        WHERE proposal_id=$1 AND chain_id=$13 AND lower(manager_address)=lower($14) RETURNING *
      `, [input.proposalId, input.evidence.id, input.evidence.provider, input.evidence.sourceUrl,
        input.evidence.retrievedAt, input.evidence.metric, observedValue, input.comparison,
        input.targetValue, proposedOutcome, evidenceHash, input.evidence.contentHash, input.chainId, input.managerAddress]);
      await client.query(
        `UPDATE market_data_evidence e SET verification_status = 'STALE'
          WHERE e.id = $1 AND e.verification_status = 'UNREVIEWED'
            AND NOT EXISTS (SELECT 1 FROM market_resolution_recommendations r WHERE r.evidence_id = e.id)`,
        [previous.evidence_id],
      );
      await client.query("COMMIT");
      return mapRecommendation(updated.rows[0]);
    }

    const inserted = await client.query(`
      INSERT INTO market_resolution_recommendations
        (proposal_id, chain_id, manager_address, evidence_id, provider, source_url, retrieved_at, metric, observed_value,
         comparison, target_value, proposed_outcome, evidence_hash, content_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      RETURNING *
    `, [input.proposalId, input.chainId, input.managerAddress.toLowerCase(), input.evidence.id, input.evidence.provider, input.evidence.sourceUrl,
      input.evidence.retrievedAt, input.evidence.metric, observedValue, input.comparison,
      input.targetValue, proposedOutcome, evidenceHash, input.evidence.contentHash]);
    await client.query("COMMIT");
    return mapRecommendation(inserted.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The published evidence text, when this record's fingerprint is the data fingerprint. */
export function evidencePayloadForRecord(row: any): string {
  try {
    const payload = canonicalEvidencePayload({
      provider: row.provider, sourceUrl: row.source_url, retrievedAt: row.retrieved_at, metric: row.metric,
      observedValue: Number(row.observed_value), comparison: row.comparison, targetValue: Number(row.target_value),
      proposedOutcome: row.proposed_outcome, contentHash: row.content_hash ?? "",
    });
    return evidenceFingerprint({
      provider: row.provider, sourceUrl: row.source_url, retrievedAt: row.retrieved_at, metric: row.metric,
      observedValue: Number(row.observed_value), comparison: row.comparison, targetValue: Number(row.target_value),
      proposedOutcome: row.proposed_outcome, contentHash: row.content_hash ?? "",
    }).toLowerCase() === String(row.evidence_hash).toLowerCase() ? payload : "";
  } catch {
    return "";
  }
}

function mapRecommendation(row: any): ResolutionRecommendation {
  return {
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    evidenceId: row.evidence_id,
    provider: row.provider,
    sourceUrl: row.source_url,
    retrievedAt: new Date(row.retrieved_at).toISOString(),
    metric: row.metric,
    observedValue: Number(row.observed_value),
    comparison: row.comparison,
    targetValue: Number(row.target_value),
    proposedOutcome: row.proposed_outcome,
    evidenceHash: row.evidence_hash,
    contentHash: row.content_hash ?? "",
    evidencePayload: evidencePayloadForRecord(row),
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function getResolutionRecommendation(proposalId: string, chainId?: number, managerAddress?: string): Promise<ResolutionRecommendation | null> {
  if ((chainId === undefined) !== (managerAddress === undefined)) throw new Error("Resolution lookup requires both chainId and managerAddress.");
  const result = chainId === undefined
    ? await database.query("SELECT * FROM market_resolution_recommendations WHERE proposal_id=$1 ORDER BY created_at DESC LIMIT 2", [proposalId])
    : await database.query("SELECT * FROM market_resolution_recommendations WHERE proposal_id=$1 AND chain_id=$2 AND lower(manager_address)=lower($3)", [proposalId, chainId, managerAddress]);
  if (result.rows.length > 1) return null;
  return result.rows[0] ? mapRecommendation(result.rows[0]) : null;
}
