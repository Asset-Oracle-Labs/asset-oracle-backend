import { keccak256, toBytes } from "viem";

/**
 * The evidence fingerprint validators commit on-chain: a hash of the exact data the result was
 * based on (provider, source, when it was fetched, the metric and value, the rule and outcome,
 * and the hash of the provider's raw response), not just the link, which could change later.
 * Anyone can rebuild the same text from the published record and check the hash.
 */
export const EVIDENCE_FORMAT = "asset-oracle-evidence-v1";

export type EvidencePayloadInput = {
  provider: string;
  sourceUrl: string;
  retrievedAt: string | Date;
  metric: string;
  observedValue: number;
  comparison: string;
  targetValue: number;
  proposedOutcome: string;
  contentHash: string;
};

/** Fixed field order, trimmed text, ISO time and lower-case hash, so the text is always identical. */
export function canonicalEvidencePayload(input: EvidencePayloadInput): string {
  const retrievedAt = new Date(input.retrievedAt);
  if (Number.isNaN(retrievedAt.getTime())) throw new Error("Evidence time is not a valid date.");
  if (!Number.isFinite(input.observedValue) || !Number.isFinite(input.targetValue)) {
    throw new Error("Evidence values must be finite numbers.");
  }
  return JSON.stringify({
    format: EVIDENCE_FORMAT,
    provider: input.provider.trim().toLowerCase(),
    sourceUrl: input.sourceUrl.trim(),
    retrievedAt: retrievedAt.toISOString(),
    metric: input.metric.trim(),
    observedValue: input.observedValue,
    comparison: input.comparison.trim().toUpperCase(),
    targetValue: input.targetValue,
    proposedOutcome: input.proposedOutcome.trim().toUpperCase(),
    contentHash: input.contentHash.trim().toLowerCase().replace(/^0x/, ""),
  });
}

export function evidenceFingerprint(input: EvidencePayloadInput): `0x${string}` {
  return keccak256(toBytes(canonicalEvidencePayload(input)));
}
