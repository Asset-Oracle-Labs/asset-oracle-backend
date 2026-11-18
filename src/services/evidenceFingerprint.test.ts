import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, toBytes } from "viem";
import { canonicalEvidencePayload, evidenceFingerprint } from "./evidenceFingerprint.js";

const base = {
  provider: "CoinGecko",
  sourceUrl: " https://api.coingecko.com/api/v3/coins/bitcoin/history?date=18-11-2026 ",
  retrievedAt: "2026-11-18T07:00:05.000Z",
  metric: "price_usd",
  observedValue: 91234.5,
  comparison: "ABOVE",
  targetValue: 90000,
  proposedOutcome: "YES",
  contentHash: "AB".repeat(32),
};

test("the same evidence always gives the same fingerprint", () => {
  const again = { ...base, provider: "coingecko", retrievedAt: new Date("2026-11-18T07:00:05Z"), contentHash: "0x" + "ab".repeat(32) };
  assert.equal(evidenceFingerprint(base), evidenceFingerprint(again));
  assert.equal(evidenceFingerprint(base), keccak256(toBytes(canonicalEvidencePayload(base))));
});

test("any change to the data changes the fingerprint, and it is not the link's hash", () => {
  const fingerprint = evidenceFingerprint(base);
  assert.notEqual(fingerprint, evidenceFingerprint({ ...base, observedValue: 91234.6 }));
  assert.notEqual(fingerprint, evidenceFingerprint({ ...base, retrievedAt: "2026-11-18T07:00:06.000Z" }));
  assert.notEqual(fingerprint, evidenceFingerprint({ ...base, contentHash: "cd".repeat(32) }));
  assert.notEqual(fingerprint, evidenceFingerprint({ ...base, proposedOutcome: "NO" }));
  assert.notEqual(fingerprint, keccak256(toBytes(base.sourceUrl.trim())));
});

test("the published text lists every field in a fixed order", () => {
  const text = canonicalEvidencePayload(base);
  assert.deepEqual(Object.keys(JSON.parse(text)), ["format", "provider", "sourceUrl", "retrievedAt", "metric", "observedValue", "comparison", "targetValue", "proposedOutcome", "contentHash"]);
  assert.throws(() => canonicalEvidencePayload({ ...base, retrievedAt: "not a date" }));
  assert.throws(() => canonicalEvidencePayload({ ...base, observedValue: Number.NaN }));
});
