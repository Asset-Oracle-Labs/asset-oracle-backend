import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidenceCollectedDigest, buildEvidenceMissedDigest, buildManualCheckDigest } from "./evidenceAlerts.js";

test("missed-evidence digest is an admin follow-up, not a validator vote alert", () => {
  const text = buildEvidenceMissedDigest([{ question: "Will BTC close above 90k?" }]);
  assert.match(text, /could not collect provider evidence for 1 market/);
  assert.match(text, /Owner: .*Collect evidence/);
  assert.match(text, /not a validator vote notification/);
  assert.doesNotMatch(text, /Validators: please research/);
  assert.match(text, /<table/);
});

test("collected digest tells validators they can review", () => {
  const text = buildEvidenceCollectedDigest([{ question: "A?" }, { question: "B?" }]);
  assert.match(text, /collected for 2 markets/);
  assert.match(text, /review it under Provider evidence/);
});

test("manual-check digest directs the owner to investigate until a vote is actionable", () => {
  const text = buildManualCheckDigest([{ question: "A?" }]);
  assert.match(text, /No provider result yet for 1 market/);
  assert.match(text, /Owner: check the provider\/evidence issue in Admin/);
  assert.match(text, /notified separately only when an on-chain vote is actionable/);
});
