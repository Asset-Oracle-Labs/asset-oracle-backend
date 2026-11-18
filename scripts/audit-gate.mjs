#!/usr/bin/env node
// Dependency gate (pre-mainnet audit AO-06): fails on any high or critical npm advisory unless the
// package is listed, with a reason and a review date, in audit-exceptions.json next to package.json.
// Usage: node scripts/audit-gate.mjs [directory]   (default: current directory)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? ".");
let raw;
try {
  raw = execFileSync("npm", ["audit", "--json"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
} catch (error) {
  raw = error.stdout; // npm audit exits non-zero when it finds anything
}
let report;
try { report = JSON.parse(raw); } catch { console.error("npm audit did not return JSON; failing safe."); process.exit(1); }

const exceptionsFile = join(dir, "audit-exceptions.json");
const exceptions = existsSync(exceptionsFile) ? JSON.parse(readFileSync(exceptionsFile, "utf8")) : {};
const today = new Date().toISOString().slice(0, 10);
const rank = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const blocking = [];
const accepted = [];
for (const [name, v] of Object.entries(report.vulnerabilities ?? {})) {
  if ((rank[v.severity] ?? 0) < rank.high) continue;
  const exception = exceptions[name];
  if (exception?.reason && exception?.reviewBy && exception.reviewBy >= today) accepted.push({ name, severity: v.severity, ...exception });
  else blocking.push({ name, severity: v.severity, direct: v.isDirect, fixAvailable: Boolean(v.fixAvailable) });
}
console.log(JSON.stringify({ directory: dir, summary: report.metadata?.vulnerabilities, accepted, blocking }, null, 2));
if (blocking.length) {
  console.error(`Dependency gate failed: ${blocking.length} high/critical advisories without a current exception. Fix them, or add each to audit-exceptions.json with "reason" and "reviewBy" (YYYY-MM-DD).`);
  process.exit(1);
}
console.log("Dependency gate passed.");
