import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CALLBACK_ATTEMPTS, VERIFY_RESULT_TYPES, callbackSignatureHeader, checkCallbackSignature, isPublicIpAddress, messageForJson,
  nextCallbackDelayMs, partnerCallbackSecret, verifyDomain, verifyResultMessage,
} from "./verifyAttestation.js";

const HASH = `0x${"AB".repeat(32)}`;
const row = {
  id: "vr_abcdefghijklmnopqrstuvwx", external_id: "px-1", status: "PROPOSED", outcome: "YES", evidence_hash: HASH,
  proposed_at: "2026-12-31T01:00:00Z", finalized_at: null,
};

test("the signed message covers the decided result and nothing undecided", () => {
  const message = verifyResultMessage(row);
  assert.ok(message);
  assert.equal(message.evidenceHash, HASH.toLowerCase());
  assert.equal(message.proposedAt, BigInt(Date.parse("2026-12-31T01:00:00Z") / 1000));
  assert.equal(message.finalizedAt, 0n);
  const final = verifyResultMessage({ ...row, status: "FINAL", finalized_at: "2027-01-01T01:00:00Z" });
  assert.equal(final?.finalizedAt, BigInt(Date.parse("2027-01-01T01:00:00Z") / 1000));
  assert.equal(verifyResultMessage({ ...row, status: "VOTING" }), null);
  assert.equal(verifyResultMessage({ ...row, status: "DISPUTED" }), null);
  assert.equal(verifyResultMessage({ ...row, outcome: null }), null);
  assert.equal(verifyResultMessage({ ...row, evidence_hash: "0x12" }), null);
  assert.equal(messageForJson(message).proposedAt, String(message.proposedAt));
});

test("domain and types are fixed", () => {
  assert.deepEqual(verifyDomain(42421), { name: "Asset Oracle Verify", version: "1", chainId: 42421 });
  assert.deepEqual(VERIFY_RESULT_TYPES.VerifyResult.map((field) => field.name),
    ["requestId", "externalId", "status", "outcome", "evidenceHash", "proposedAt", "finalizedAt"]);
});

test("callback secrets differ per partner and signatures check out", () => {
  const a = partnerCallbackSecret("master", "0xAAAA000000000000000000000000000000000000");
  assert.equal(a, partnerCallbackSecret("master", "0xaaaa000000000000000000000000000000000000"));
  assert.notEqual(a, partnerCallbackSecret("master", "0xbbbb000000000000000000000000000000000000"));
  assert.notEqual(a, partnerCallbackSecret("other", "0xaaaa000000000000000000000000000000000000"));

  const body = JSON.stringify({ event: "result.final" });
  const header = callbackSignatureHeader(a, 1_800_000_000, body);
  assert.equal(checkCallbackSignature(a, header, body, 1_800_000_100), true);
  assert.equal(checkCallbackSignature(a, header, body + " ", 1_800_000_100), false, "changed body");
  assert.equal(checkCallbackSignature("wrong", header, body, 1_800_000_100), false, "wrong secret");
  assert.equal(checkCallbackSignature(a, header, body, 1_800_001_000), false, "too old");
  assert.equal(checkCallbackSignature(a, "t=1800000000,v1=zz", body, 1_800_000_000), false);
  assert.equal(checkCallbackSignature(a, "", body, 1_800_000_000), false);
});

test("callbacks retry with growing delays, then give up", () => {
  assert.equal(nextCallbackDelayMs(1), 60_000);
  assert.equal(nextCallbackDelayMs(2), 5 * 60_000);
  assert.equal(nextCallbackDelayMs(MAX_CALLBACK_ATTEMPTS - 1), 24 * 3_600_000);
  assert.equal(nextCallbackDelayMs(MAX_CALLBACK_ATTEMPTS), null);
});

test("callbacks only go to public addresses", () => {
  for (const ok of ["8.8.8.8", "104.16.1.1", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPublicIpAddress(ok), true, ok);
  for (const bad of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.1", "::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "2001:db8::1", "999.1.1.1", "not-an-ip",
  ]) assert.equal(isPublicIpAddress(bad), false, bad);
});
