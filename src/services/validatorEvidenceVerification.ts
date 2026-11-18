import { keccak256, toBytes } from "viem";

/**
 * A validator's on-chain evidence hash must commit to the exact normalized source URL
 * stored by the API. The same trim rule is applied before hashing and persistence.
 */
export function evidenceHashMatchesSourceUrl(evidenceHash: string, sourceUrl: string): boolean {
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidenceHash)) return false;
  const expected = keccak256(toBytes(sourceUrl.trim()));
  return evidenceHash.toLowerCase() === expected.toLowerCase();
}

/**
 * Accepted evidence hashes: the hash of the source link (a validator's own source), or, when the
 * validator used the market's prepared evidence, that evidence's data fingerprint.
 */
export function evidenceHashAccepted(
  evidenceHash: string,
  sourceUrl: string,
  prepared: { sourceUrl: string; evidenceHash: string } | null | undefined,
): boolean {
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidenceHash)) return false;
  if (evidenceHashMatchesSourceUrl(evidenceHash, sourceUrl)) return true;
  return Boolean(prepared
    && prepared.sourceUrl.trim() === sourceUrl.trim()
    && /^0x[0-9a-fA-F]{64}$/.test(prepared.evidenceHash)
    && prepared.evidenceHash.toLowerCase() === evidenceHash.toLowerCase());
}
