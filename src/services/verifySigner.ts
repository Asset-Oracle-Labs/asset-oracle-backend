import { privateKeyToAccount } from "viem/accounts";
import { NETWORK } from "../config/network.js";
import { VERIFY_RESULT_TYPES, VERIFY_SIGNATURE_SCHEME, messageForJson, verifyDomain, verifyResultMessage } from "./verifyAttestation.js";

/**
 * The Verify signing key (VERIFY_SIGNER_PRIVATE_KEY). It signs results only: it holds no funds and never sends a
 * transaction, so it must be a fresh key used for nothing else. Without it, results are served unsigned.
 */
type Signer = ReturnType<typeof privateKeyToAccount>;
let cached: { key: string; signer: Signer | null } | null = null;

export function verifySigner(env: NodeJS.ProcessEnv = process.env): Signer | null {
  const key = env.VERIFY_SIGNER_PRIVATE_KEY?.trim() ?? "";
  if (cached && cached.key === key) return cached.signer;
  let signer: Signer | null = null;
  if (key) {
    if (/^0x[0-9a-fA-F]{64}$/.test(key)) signer = privateKeyToAccount(key as `0x${string}`);
    else console.error("VERIFY_SIGNER_PRIVATE_KEY is not a 0x-prefixed 32-byte hex key; Verify results are served unsigned.");
  }
  cached = { key, signer };
  return signer;
}

/** What partners need to check signatures. */
export function verifySignerInfo(chainId = NETWORK.chainId) {
  const signer = verifySigner();
  return {
    signer: signer?.address ?? null,
    scheme: VERIFY_SIGNATURE_SCHEME,
    domain: verifyDomain(chainId),
    primaryType: "VerifyResult" as const,
    types: VERIFY_RESULT_TYPES,
  };
}

export type VerifyAttestation = {
  signer: `0x${string}`;
  scheme: typeof VERIFY_SIGNATURE_SCHEME;
  domain: ReturnType<typeof verifyDomain>;
  primaryType: "VerifyResult";
  message: ReturnType<typeof messageForJson>;
  signature: `0x${string}`;
};

/** The signed result for a proposed or final request, or null (not decided yet, or no signing key configured). */
export async function attestVerifyResult(row: Parameters<typeof verifyResultMessage>[0] & { chain_id: number }): Promise<VerifyAttestation | null> {
  const signer = verifySigner();
  const message = verifyResultMessage(row);
  if (!signer || !message) return null;
  const domain = verifyDomain(Number(row.chain_id));
  const signature = await signer.signTypedData({ domain, types: VERIFY_RESULT_TYPES, primaryType: "VerifyResult", message });
  return { signer: signer.address, scheme: VERIFY_SIGNATURE_SCHEME, domain, primaryType: "VerifyResult", message: messageForJson(message), signature };
}
