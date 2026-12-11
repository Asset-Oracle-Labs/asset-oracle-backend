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
 * The fingerprint every validator commits for a market with no prepared evidence. Verify only counts votes as
 * matching when the answer AND the fingerprint are the same, so all validators must commit the same one. The
 * validator dashboard computes the same value (asset-oracle: src/utils/voteFingerprint.ts).
 */
export function sharedMarketVoteFingerprint(chainId: number, managerAddress: string, marketId: string | number | bigint): `0x${string}` {
  return keccak256(toBytes(`asset-oracle-verify-vote:${chainId}:${managerAddress.toLowerCase()}:${String(marketId)}`));
}

/**
 * Accepted evidence hashes: the market's prepared evidence fingerprint or the market's shared fingerprint, which
 * every validator commits whatever link they checked, or, for votes cast before the shared fingerprint, the hash
 * of the validator's own source link.
 */
export function evidenceHashAccepted(
  evidenceHash: string,
  sourceUrl: string,
  prepared: { sourceUrl: string; evidenceHash: string } | null | undefined,
  market?: { chainId: number; managerAddress: string; marketId: string | number | bigint },
): boolean {
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidenceHash)) return false;
  if (evidenceHashMatchesSourceUrl(evidenceHash, sourceUrl)) return true;
  if (market && sharedMarketVoteFingerprint(market.chainId, market.managerAddress, market.marketId).toLowerCase() === evidenceHash.toLowerCase()) return true;
  return Boolean(prepared
    && /^0x[0-9a-fA-F]{64}$/.test(prepared.evidenceHash)
    && prepared.evidenceHash.toLowerCase() === evidenceHash.toLowerCase());
}
