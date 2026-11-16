import { database } from "../config/database.js";

/**
 * True when the provider gave a real outcome: a finite number (or a yes/no value). This is the same test the
 * resolution step applies, so evidence that passes here can always be turned into a recommendation.
 */
export function hasUsableOutcome(value: unknown): boolean {
  if (typeof value === "boolean") return true;
  const candidate = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value)
    : typeof value === "object" && value !== null && "value" in value && (value as { value: unknown }).value !== null
      ? Number((value as { value: unknown }).value) : NaN;
  return Number.isFinite(candidate);
}

/** The bot approves evidence it has just collected. Only evidence nobody has decided on yet is touched. */
export async function approveCollectedEvidence(evidenceId: string): Promise<boolean> {
  const result = await database.query(
    `UPDATE market_data_evidence SET verification_status = 'ACCEPTED'
     WHERE id = $1 AND verification_status = 'UNREVIEWED'
       AND NOT EXISTS (SELECT 1 FROM market_data_evidence_reviews WHERE evidence_id = $1)`,
    [evidenceId],
  );
  return (result.rowCount ?? 0) === 1;
}
