import { database } from "../config/database.js";
import { listEvidenceReviewQueue } from "./marketEvidenceReviewStore.js";
import { currentContractCondition } from "./currentContract.js";
import { VALIDATOR_DECIDED_SQL_LIST } from "./validatorDecided.js";

/** How long finished (accepted, rejected or outdated) evidence stays visible in the validator's "Done" tab. */
const DONE_DAYS = 7;

export type PendingEvidenceMarket = {
  proposalId: string;
  question: string;
  category: string;
  provider: string;
  observationTime: string;
  resolvesAt: string;
};

/** Approved provider-backed markets for which no evidence is stored yet: the bot is still working on them. */
export async function listPendingEvidenceMarkets(): Promise<PendingEvidenceMarket[]> {
  const result = await database.query(
    `SELECT p.id, p.question, p.category, p."resolvesAt", p."resolutionRule"
       FROM market_proposals p
      WHERE p.status = 'APPROVED'
        AND ${currentContractCondition("p")}
        AND lower(p."resolutionRule"->>'sourceId') NOT IN ${VALIDATOR_DECIDED_SQL_LIST}
        AND p."resolvesAt" > NOW() - INTERVAL '2 days'
        AND NOT EXISTS (SELECT 1 FROM market_data_evidence e WHERE e.proposal_id = p.id)
      ORDER BY p."resolvesAt" ASC
      LIMIT 100`,
  );
  return result.rows.map((row) => {
    const rule = typeof row.resolutionRule === "string" ? JSON.parse(row.resolutionRule) : row.resolutionRule;
    return {
      proposalId: row.id as string,
      question: row.question as string,
      category: row.category as string,
      provider: String(rule?.sourceId ?? ""),
      observationTime: String(rule?.observationTime ?? ""),
      resolvesAt: new Date(row.resolvesAt).toISOString(),
    };
  });
}

/** Evidence already decided in the last week, so validators can see what is finished. */
export async function listRecentlyDecidedEvidence(validatorAddress: string) {
  const queue = await listEvidenceReviewQueue(validatorAddress);
  const result = await database.query(
    `SELECT e.id, e.proposal_id, p.question, p.category, e.provider, e.source_url,
            e.retrieved_at, e.content_hash, e.raw_data, e.metric, e.normalized_value,
            e.verification_status, e.created_at,
            (SELECT own.decision FROM market_data_evidence_reviews own
              WHERE own.evidence_id = e.id AND lower(own.validator_address) = lower($1)) AS my_decision,
            COUNT(r.id) FILTER (WHERE r.decision = 'ACCEPTED')::int AS accepted_reviews,
            COUNT(r.id) FILTER (WHERE r.decision = 'REJECTED')::int AS rejected_reviews
       FROM market_data_evidence e
       INNER JOIN market_proposals p ON p.id = e.proposal_id
       LEFT JOIN market_data_evidence_reviews r ON r.evidence_id = e.id
      WHERE e.verification_status <> 'UNREVIEWED'
        AND ${currentContractCondition("p")}
        AND e.created_at > NOW() - INTERVAL '${DONE_DAYS} days'
      GROUP BY e.id, p.question, p.category
      ORDER BY e.retrieved_at DESC
      LIMIT 100`,
    [validatorAddress],
  );
  const done = result.rows.map((row) => ({
    id: row.id as string,
    proposalId: row.proposal_id as string,
    question: row.question as string,
    category: row.category as string,
    provider: row.provider as string,
    sourceUrl: row.source_url as string,
    retrievedAt: new Date(row.retrieved_at).toISOString(),
    contentHash: row.content_hash as string,
    rawData: row.raw_data,
    metric: row.metric as string,
    normalizedValue: row.normalized_value,
    verificationStatus: row.verification_status as string,
    myDecision: row.my_decision as string | null,
    createdAt: new Date(row.created_at).toISOString(),
    acceptedReviews: Number(row.accepted_reviews ?? 0),
    rejectedReviews: Number(row.rejected_reviews ?? 0),
    reviews: [],
  }));
  return [...queue, ...done];
}
