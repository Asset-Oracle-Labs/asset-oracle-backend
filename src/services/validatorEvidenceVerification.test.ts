import test from "node:test";
import assert from "node:assert/strict";
import { keccak256, toBytes } from "viem";
import { evidenceHashMatchesSourceUrl } from "./validatorEvidenceVerification.js";

const sourceUrl = "https://official.example/results";
const hash = keccak256(toBytes(sourceUrl));

test("accepts a hash that commits to the exact source URL", () => {
  assert.equal(evidenceHashMatchesSourceUrl(hash, sourceUrl), true);
});

test("normalizes surrounding whitespace consistently", () => {
  assert.equal(evidenceHashMatchesSourceUrl(hash, `  ${sourceUrl}  `), true);
});

test("rejects a hash for a different source URL", () => {
  assert.equal(evidenceHashMatchesSourceUrl(hash, "https://attacker.example/fake"), false);
});

test("rejects malformed hashes", () => {
  assert.equal(evidenceHashMatchesSourceUrl("0x1234", sourceUrl), false);
});

test("accepts the prepared evidence fingerprint whatever link the validator checked", async () => {
  const { evidenceHashAccepted } = await import("./validatorEvidenceVerification.js");
  const { keccak256: hash, toBytes: bytes } = await import("viem");
  const url = "https://api.example.com/price";
  const fingerprint = hash(bytes("payload"));
  const prepared = { sourceUrl: ` ${url} `, evidenceHash: fingerprint };
  assert.equal(evidenceHashAccepted(fingerprint, url, prepared), true);
  assert.equal(evidenceHashAccepted(hash(bytes(url)), url, prepared), true);
  assert.equal(evidenceHashAccepted(fingerprint, "https://other.example", prepared), true);
  assert.equal(evidenceHashAccepted(fingerprint, url, null), false);
  assert.equal(evidenceHashAccepted("0x12", url, prepared), false);
});

test("accepts the market's shared fingerprint, which every validator commits, and nothing from another market", async () => {
  const { evidenceHashAccepted, sharedMarketVoteFingerprint } = await import("./validatorEvidenceVerification.js");
  const { keccak256: hash, toBytes: bytes } = await import("viem");
  const manager = "0x6647685320A72415a0dd101c6e80b28854c445f9";
  const market = { chainId: 42421, managerAddress: manager, marketId: "54" };
  const shared = sharedMarketVoteFingerprint(42421, manager, "54");
  // Same value the validator dashboard commits (asset-oracle: src/utils/voteFingerprint.ts).
  assert.equal(shared, hash(bytes(`asset-oracle-verify-vote:42421:${manager.toLowerCase()}:54`)));
  assert.equal(evidenceHashAccepted(shared, "https://livescores.com", null, market), true);
  assert.equal(evidenceHashAccepted(shared, "https://livescores.com", null), false);
  assert.equal(evidenceHashAccepted(sharedMarketVoteFingerprint(42421, manager, "55"), "https://livescores.com", null, market), false);
});
