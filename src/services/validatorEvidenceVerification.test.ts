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

test("accepts the prepared evidence fingerprint only with that evidence's own link", async () => {
  const { evidenceHashAccepted } = await import("./validatorEvidenceVerification.js");
  const { keccak256: hash, toBytes: bytes } = await import("viem");
  const url = "https://api.example.com/price";
  const fingerprint = hash(bytes("payload"));
  const prepared = { sourceUrl: ` ${url} `, evidenceHash: fingerprint };
  assert.equal(evidenceHashAccepted(fingerprint, url, prepared), true);
  assert.equal(evidenceHashAccepted(hash(bytes(url)), url, prepared), true);
  assert.equal(evidenceHashAccepted(fingerprint, "https://other.example", prepared), false);
  assert.equal(evidenceHashAccepted(fingerprint, url, null), false);
  assert.equal(evidenceHashAccepted("0x12", url, prepared), false);
});
