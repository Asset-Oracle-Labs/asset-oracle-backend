import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidenceCollectedDigest, buildEvidenceMissedDigest, buildManualCheckDigest } from "./evidenceAlerts.js";

test("missed-evidence digest tells both the owner and the validators what to do", () => {
  const text = buildEvidenceMissedDigest([{ question: "Will BTC close above 90k?" }]);
  assert.match(text, /could not collect provider evidence for 1 market/);
  assert.match(text, /Owner: .*Collect evidence/);
  assert.match(text, /Validators: please research/);
  assert.match(text, /\+----/);
});

test("collected digest tells validators they can review", () => {
  const text = buildEvidenceCollectedDigest([{ question: "A?" }, { question: "B?" }]);
  assert.match(text, /collected for 2 markets/);
  assert.match(text, /review it under Provider evidence/);
});

test("manual-check digest asks validators to research by hand", () => {
  const text = buildManualCheckDigest([{ question: "A?" }]);
  assert.match(text, /No provider result yet for 1 market/);
  assert.match(text, /Validators: please research these by hand/);
});
