import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidenceMissedDigest } from "./evidenceAlerts.js";

test("missed-evidence digest tells the admin what to do", () => {
  const text = buildEvidenceMissedDigest([{ question: "Will BTC close above 90k?" }]);
  assert.match(text, /1 market needs you to collect provider evidence/);
  assert.match(text, /Collect evidence/);
  assert.match(text, /\+----/);
});
