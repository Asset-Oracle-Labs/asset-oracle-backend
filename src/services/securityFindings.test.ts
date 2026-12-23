import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPlannedChange, loadSecurityFindings, parseSecurityFindings } from "./securityFindings.js";

const example = readFileSync(new URL("../../docs/security-findings.example.json", import.meta.url), "utf8");

test("the example findings document passes the checks", () => {
  const document = parseSecurityFindings(example);
  assert.equal(document.findings.length, 2);
  assert.equal(document.findings[0].steps[0].done, true);
  assert.equal(document.plannedChanges[0].chainId, 42420);
});

test("a bad document names the first problem instead of loading half of it", () => {
  const bad = (change: (doc: any) => void) => {
    const doc = JSON.parse(example);
    change(doc);
    return () => parseSecurityFindings(JSON.stringify(doc));
  };
  assert.throws(bad((doc) => { doc.findings[0].severity = "SEVERE"; }), /findings\[0\]\.severity/);
  assert.throws(bad((doc) => { doc.findings[1].id = doc.findings[0].id; }), /listed twice/);
  assert.throws(bad((doc) => { delete doc.findings[1].verifiedAt; }), /verifiedAt/);
  assert.throws(bad((doc) => { doc.findings[0].fixLink = "https://example.com/pull/1"; }), /fixLink/);
  assert.throws(bad((doc) => { doc.findings[0].extra = true; }), /not a known field/);
  assert.throws(bad((doc) => { doc.plannedChanges[0].next = "0x123"; }), /plannedChanges\[0\]\.next/);
  assert.throws(() => parseSecurityFindings("{"), /not valid JSON/);
});

test("the findings come from SECURITY_FINDINGS_JSON first, then the repository file, then nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "findings-"));
  assert.deepEqual(loadSecurityFindings({}, dir), { source: "none", document: null, error: null });
  mkdirSync(join(dir, "config"));
  writeFileSync(join(dir, "config", "security-findings.json"), example);
  assert.equal(loadSecurityFindings({}, dir).source, "file");
  const fromEnv = loadSecurityFindings({ SECURITY_FINDINGS_JSON: example }, dir);
  assert.equal(fromEnv.source, "env");
  assert.equal(fromEnv.document?.findings.length, 2);
  const broken = loadSecurityFindings({ SECURITY_FINDINGS_JSON: "{" }, dir);
  assert.equal(broken.document, null);
  assert.match(broken.error ?? "", /^SECURITY_FINDINGS_JSON was not loaded/);
});

test("a pending change counts as planned only on the same chain, contract and new address", () => {
  const planned = [{ chainId: 42420, contract: "Markets", next: "0x000000000000000000000000000000000000dEaD" }];
  assert.equal(isPlannedChange(planned, 42420, "markets", "0x000000000000000000000000000000000000dead"), true);
  assert.equal(isPlannedChange(planned, 56, "Markets", "0x000000000000000000000000000000000000dead"), false);
  assert.equal(isPlannedChange(planned, 42420, "Verify", "0x000000000000000000000000000000000000dead"), false);
  assert.equal(isPlannedChange(planned, 42420, "Markets", "0x000000000000000000000000000000000000beef"), false);
});
