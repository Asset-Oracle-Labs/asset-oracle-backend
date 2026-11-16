import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidenceApprovedDigest } from "./evidenceAlerts.js";

process.env.DATABASE_URL ??= "postgres://test:test@localhost/test";
const { hasUsableOutcome } = await import("./evidenceAutoApproval.js");

test("a number, a numeric string, a value object and a yes/no count as an outcome", () => {
  assert.equal(hasUsableOutcome(67250.5), true);
  assert.equal(hasUsableOutcome(0), true);
  assert.equal(hasUsableOutcome("3.25"), true);
  assert.equal(hasUsableOutcome({ value: "4.1" }), true);
  assert.equal(hasUsableOutcome(true), true);
});

test("no value, an empty value or text is not an outcome", () => {
  assert.equal(hasUsableOutcome(null), false);
  assert.equal(hasUsableOutcome(undefined), false);
  assert.equal(hasUsableOutcome(""), false);
  assert.equal(hasUsableOutcome("n/a"), false);
  assert.equal(hasUsableOutcome({ value: null }), false);
  assert.equal(hasUsableOutcome(Number.NaN), false);
});

test("approved digest says the bot approved it and what happens next", () => {
  const text = buildEvidenceApprovedDigest([{ question: "A?" }, { question: "B?" }]);
  assert.match(text, /approved by the bot for 2 markets/);
  assert.match(text, /No validator action is needed/);
  assert.match(text, /<table/);
});
