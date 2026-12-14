/**
 * Asset Oracle Verify, phase 3: signed results and signed callbacks (pilot). Pure, so they can be tested.
 *
 * - Results: a proposed or final result is signed with the Verify key as EIP-712 typed data. Anyone can check it with
 *   the published signer address (viem verifyTypedData, ethers verifyTypedData, or on-chain with ecrecover).
 * - Callbacks: each partner gets a callback secret derived from VERIFY_CALLBACK_SECRET and its wallet. Every callback
 *   carries "X-Asset-Oracle-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${body}`>".
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const VERIFY_DOMAIN_NAME = "Asset Oracle Verify";
export const VERIFY_DOMAIN_VERSION = "1";

/** The EIP-712 types partners use to check a result. Field order is part of the format: never reorder. */
export const VERIFY_RESULT_TYPES = {
  VerifyResult: [
    { name: "requestId", type: "string" },
    { name: "externalId", type: "string" },
    { name: "status", type: "string" },
    { name: "outcome", type: "string" },
    { name: "evidenceHash", type: "bytes32" },
    { name: "proposedAt", type: "uint64" },
    { name: "finalizedAt", type: "uint64" },
  ],
} as const;

export type VerifyResultMessage = {
  requestId: string;
  externalId: string;
  status: "PROPOSED" | "FINAL";
  outcome: "YES" | "NO" | "INVALID";
  evidenceHash: `0x${string}`;
  proposedAt: bigint;
  finalizedAt: bigint;
};

export function verifyDomain(chainId: number) {
  return { name: VERIFY_DOMAIN_NAME, version: VERIFY_DOMAIN_VERSION, chainId };
}

const seconds = (value: Date | string | null): bigint => (value === null ? 0n : BigInt(Math.floor(new Date(value).getTime() / 1000)));

/**
 * The message signed for a result, or null when there is nothing to sign yet (no decided outcome). A result decided
 * without an evidence hash would be a bug, so it is never signed.
 */
export function verifyResultMessage(row: {
  id: string; external_id: string; status: string; outcome: string | null; evidence_hash: string | null;
  proposed_at: Date | string | null; finalized_at: Date | string | null;
}): VerifyResultMessage | null {
  if (row.status !== "PROPOSED" && row.status !== "FINAL") return null;
  if (row.outcome !== "YES" && row.outcome !== "NO" && row.outcome !== "INVALID") return null;
  if (!row.evidence_hash || !/^0x[0-9a-fA-F]{64}$/.test(row.evidence_hash) || !row.proposed_at) return null;
  return {
    requestId: row.id,
    externalId: row.external_id,
    status: row.status,
    outcome: row.outcome,
    evidenceHash: row.evidence_hash.toLowerCase() as `0x${string}`,
    proposedAt: seconds(row.proposed_at),
    finalizedAt: row.status === "FINAL" ? seconds(row.finalized_at) : 0n,
  };
}

/** JSON-safe form of the message (uint64 values as decimal strings). */
export function messageForJson(message: VerifyResultMessage) {
  return { ...message, proposedAt: message.proposedAt.toString(), finalizedAt: message.finalizedAt.toString() };
}

/**
 * The signature scheme of a Verify result, published with every signature so partners can switch schemes without
 * guessing. Today: EIP-712 typed data signed with secp256k1 ECDSA. A quantum-safe scheme (for example ML-DSA) will be
 * added next to it, with its own name, before ECDSA is retired (docs/POST-QUANTUM-READINESS.md, runbook step 7).
 */
export const VERIFY_SIGNATURE_SCHEME = "eip712-secp256k1" as const;

// ------------------------------------------------------------------ callbacks

/** One partner's callback secret: HMAC of its wallet under the master secret, so nothing extra is stored. */
export function partnerCallbackSecret(masterSecret: string, wallet: string): string {
  return createHmac("sha256", masterSecret).update(`asset-oracle-verify-callback:${wallet.toLowerCase()}`).digest("hex");
}

export function callbackSignature(secret: string, timestampSeconds: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestampSeconds}.${body}`).digest("hex");
}

export function callbackSignatureHeader(secret: string, timestampSeconds: number, body: string): string {
  return `t=${timestampSeconds},v1=${callbackSignature(secret, timestampSeconds, body)}`;
}

/** What a partner runs on its side: true for a genuine, recent callback. Exported for tests and the docs example. */
export function checkCallbackSignature(secret: string, header: string, body: string, nowSeconds: number, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(header.split(",").map((part) => part.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  const v1 = parts.v1 ?? "";
  if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > toleranceSeconds || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const expected = Buffer.from(callbackSignature(secret, t, body), "hex");
  return timingSafeEqual(expected, Buffer.from(v1, "hex"));
}

/** Delays between callback attempts; after the last one the callback is given up (the partner can still poll). */
export const CALLBACK_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 3_600_000, 24 * 3_600_000] as const;
export const MAX_CALLBACK_ATTEMPTS = CALLBACK_RETRY_DELAYS_MS.length + 1;

/** Milliseconds until the next try after `attempts` failed attempts, or null when the callback should be given up. */
export function nextCallbackDelayMs(attempts: number): number | null {
  if (attempts >= MAX_CALLBACK_ATTEMPTS) return null;
  return CALLBACK_RETRY_DELAYS_MS[Math.max(0, attempts - 1)] ?? null;
}

/**
 * True only for public unicast addresses. Callbacks are refused for loopback, private, link-local, carrier-grade NAT,
 * multicast, reserved and IPv4-mapped private IPv6 addresses, so a callback URL can never reach our own network.
 */
export function isPublicIpAddress(address: string): boolean {
  const ip = address.trim().toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([v4[1], v4[2], v4[3], v4[4]].some((octet) => Number(octet) > 255)) return false;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 192 && b === 0) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  if (!ip.includes(":")) return false;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return isPublicIpAddress(mapped[1]);
  if (ip === "::" || ip === "::1") return false;
  if (/^f[cd]/.test(ip)) return false; // unique local fc00::/7
  if (/^fe[89ab]/.test(ip)) return false; // link-local fe80::/10
  if (ip.startsWith("ff")) return false; // multicast
  if (ip.startsWith("64:ff9b:") || ip.startsWith("2001:db8:") || ip.startsWith("::ffff:")) return false;
  return true;
}

export type CallbackEvent = "result.proposed" | "result.final" | "result.disputed";
