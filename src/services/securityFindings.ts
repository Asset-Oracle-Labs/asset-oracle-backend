import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The findings tracker behind the owner's Admin → Settings → Security page: every audit finding with its status and
 * fix steps, who holds each key against the audit's key plan, the path to mainnet sign-off, and the ownership,
 * validator and operator changes the owner has planned (so the page can tell a planned change from an unplanned one).
 *
 * Where it comes from, first match wins:
 * 1. SECURITY_FINDINGS_JSON on the backend service (the whole document as JSON). Use this while the audit report is
 *    confidential: both repositories are public, and a file in the repository is readable by anyone.
 * 2. config/security-findings.json in the repository, changed by pull request as fixes land.
 * 3. Nothing: the page shows the chain checks and says no findings file is set.
 *
 * A document that doesn't pass the checks below is not shown at all (the page names the first problem), rather than
 * shown half right. Pure apart from reading the file, so it is tested without a chain or database.
 */

export const SECURITY_FINDINGS_FILE = "config/security-findings.json";

export const SEVERITIES = ["HIGH", "MEDIUM", "LOW", "INFO"] as const;
export const FINDING_STATUSES = ["OPEN", "FIX_IN_REVIEW", "FIXED", "ACCEPTED", "WITHDRAWN"] as const;
export type Severity = typeof SEVERITIES[number];
export type FindingStatus = typeof FINDING_STATUSES[number];

export type FindingStep = { label: string; done: boolean };
export type Finding = {
  id: string;
  severity: Severity;
  component: string;
  title: string;
  status: FindingStatus;
  owner?: string;
  note?: string;
  steps: FindingStep[];
  /** Name of the reproduction test in contracts/test/AuditFinal.test.ts, when the auditor wrote one. */
  reproTest?: string;
  /** The pull request that fixes it (https link). */
  fixLink?: string;
  /** The commit at which the auditor confirmed the fix. */
  verifiedAt?: string;
};
export type KeyHolder = { role: string; holder: string; target: string; state: "ok" | "todo" };
export type SignOffStep = { step: string; owner: string; done: boolean };
/** A change the owner meant to make. A pending change on-chain that matches none of these is flagged. */
export type PlannedChange = { chainId: number; contract: string; next: string; note?: string };
export type AuditInfo = { reportDate: string; commit: string; verdict: string };

export type SecurityFindings = {
  audit: AuditInfo;
  findings: Finding[];
  keyHolders: KeyHolder[];
  signOff: SignOffStep[];
  plannedChanges: PlannedChange[];
};

export type LoadedFindings =
  | { source: "env" | "file"; document: SecurityFindings; error: null }
  | { source: "env" | "file" | "none"; document: null; error: string | null };

const ID = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)+$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

class FindingsError extends Error {}

function fail(path: string, message: string): never {
  throw new FindingsError(`${path}: ${message}`);
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "must be an object");
  return value as Record<string, unknown>;
}

function text(value: unknown, path: string, max = 400): string {
  if (typeof value !== "string" || !value.trim()) fail(path, "must be a non-empty text");
  if (value.length > max) fail(path, `must be at most ${max} characters`);
  return value.trim();
}

function optionalText(value: unknown, path: string, max = 400): string | undefined {
  return value === undefined || value === null || value === "" ? undefined : text(value, path, max);
}

function list(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(path, "must be a list");
  if (value.length > max) fail(path, `must have at most ${max} entries`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) fail(path, `must be one of ${allowed.join(", ")}`);
  return value as T;
}

function onlyKeys(raw: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) fail(`${path}.${key}`, "is not a known field");
}

function parseFinding(value: unknown, index: number): Finding {
  const path = `findings[${index}]`;
  const raw = object(value, path);
  onlyKeys(raw, ["id", "severity", "component", "title", "status", "owner", "note", "steps", "reproTest", "fixLink", "verifiedAt"], path);
  const id = text(raw.id, `${path}.id`, 24);
  if (!ID.test(id)) fail(`${path}.id`, "must look like AUD-H1");
  const steps = list(raw.steps ?? [], `${path}.steps`, 20).map((step, i) => {
    const stepRaw = object(step, `${path}.steps[${i}]`);
    onlyKeys(stepRaw, ["label", "done"], `${path}.steps[${i}]`);
    if (typeof stepRaw.done !== "boolean") fail(`${path}.steps[${i}].done`, "must be true or false");
    return { label: text(stepRaw.label, `${path}.steps[${i}].label`, 300), done: stepRaw.done };
  });
  const fixLink = optionalText(raw.fixLink, `${path}.fixLink`, 300);
  if (fixLink && !/^https:\/\/github\.com\/Asset-Oracle-Labs\/[A-Za-z0-9_.-]+\/pull\/\d+$/.test(fixLink)) {
    fail(`${path}.fixLink`, "must be a pull request link in Asset-Oracle-Labs");
  }
  const verifiedAt = optionalText(raw.verifiedAt, `${path}.verifiedAt`, 40);
  if (verifiedAt && !/^[0-9a-f]{7,40}$/.test(verifiedAt)) fail(`${path}.verifiedAt`, "must be a commit hash");
  const status = oneOf(raw.status, FINDING_STATUSES, `${path}.status`);
  if (status === "FIXED" && !verifiedAt) fail(`${path}.verifiedAt`, "is needed once a finding is FIXED (the commit the auditor confirmed)");
  return {
    id,
    severity: oneOf(raw.severity, SEVERITIES, `${path}.severity`),
    component: text(raw.component, `${path}.component`, 120),
    title: text(raw.title, `${path}.title`, 200),
    status,
    owner: optionalText(raw.owner, `${path}.owner`, 80),
    note: optionalText(raw.note, `${path}.note`, 600),
    steps,
    reproTest: optionalText(raw.reproTest, `${path}.reproTest`, 40),
    fixLink,
    verifiedAt,
  };
}

/** Parse and check a findings document. Throws with the first problem's path. Exported for tests. */
export function parseSecurityFindings(rawText: string): SecurityFindings {
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { throw new FindingsError("The findings document is not valid JSON."); }
  const raw = object(parsed, "document");
  onlyKeys(raw, ["audit", "findings", "keyHolders", "signOff", "plannedChanges"], "document");
  const auditRaw = object(raw.audit, "audit");
  onlyKeys(auditRaw, ["reportDate", "commit", "verdict"], "audit");
  const audit = {
    reportDate: text(auditRaw.reportDate, "audit.reportDate", 40),
    commit: text(auditRaw.commit, "audit.commit", 40),
    verdict: text(auditRaw.verdict, "audit.verdict", 300),
  };
  const findings = list(raw.findings, "findings", 200).map(parseFinding);
  const ids = new Set<string>();
  for (const finding of findings) {
    if (ids.has(finding.id)) fail("findings", `${finding.id} is listed twice`);
    ids.add(finding.id);
  }
  const keyHolders = list(raw.keyHolders ?? [], "keyHolders", 40).map((value, i) => {
    const item = object(value, `keyHolders[${i}]`);
    onlyKeys(item, ["role", "holder", "target", "state"], `keyHolders[${i}]`);
    return {
      role: text(item.role, `keyHolders[${i}].role`, 80),
      holder: text(item.holder, `keyHolders[${i}].holder`, 200),
      target: text(item.target, `keyHolders[${i}].target`, 300),
      state: oneOf(item.state, ["ok", "todo"] as const, `keyHolders[${i}].state`),
    };
  });
  const signOff = list(raw.signOff ?? [], "signOff", 40).map((value, i) => {
    const item = object(value, `signOff[${i}]`);
    onlyKeys(item, ["step", "owner", "done"], `signOff[${i}]`);
    if (typeof item.done !== "boolean") fail(`signOff[${i}].done`, "must be true or false");
    return { step: text(item.step, `signOff[${i}].step`, 300), owner: text(item.owner, `signOff[${i}].owner`, 80), done: item.done };
  });
  const plannedChanges = list(raw.plannedChanges ?? [], "plannedChanges", 100).map((value, i) => {
    const item = object(value, `plannedChanges[${i}]`);
    onlyKeys(item, ["chainId", "contract", "next", "note"], `plannedChanges[${i}]`);
    const chainId = Number(item.chainId);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) fail(`plannedChanges[${i}].chainId`, "must be a chain ID");
    const next = text(item.next, `plannedChanges[${i}].next`, 42);
    if (!ADDRESS.test(next)) fail(`plannedChanges[${i}].next`, "must be a 0x address");
    return { chainId, contract: text(item.contract, `plannedChanges[${i}].contract`, 60), next, note: optionalText(item.note, `plannedChanges[${i}].note`, 200) };
  });
  return { audit, findings, keyHolders, signOff, plannedChanges };
}

/** Where the findings come from (see the top of this file). Never throws: a bad document becomes an error message. */
export function loadSecurityFindings(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): LoadedFindings {
  const fromEnv = env.SECURITY_FINDINGS_JSON?.trim();
  const file = join(cwd, SECURITY_FINDINGS_FILE);
  const source: "env" | "file" | "none" = fromEnv ? "env" : existsSync(file) ? "file" : "none";
  if (source === "none") return { source, document: null, error: null };
  try {
    const document = parseSecurityFindings(source === "env" ? fromEnv! : readFileSync(file, "utf8"));
    return { source, document, error: null };
  } catch (error) {
    const where = source === "env" ? "SECURITY_FINDINGS_JSON" : SECURITY_FINDINGS_FILE;
    const message = error instanceof FindingsError ? error.message : "could not be read";
    return { source, document: null, error: `${where} was not loaded. ${message}.` };
  }
}

/** Is a pending change one the owner planned? Same chain, same contract name, same new address. */
export function isPlannedChange(planned: readonly PlannedChange[], chainId: number, contract: string, next: string): boolean {
  return planned.some((item) => item.chainId === chainId && item.contract.toLowerCase() === contract.toLowerCase()
    && item.next.toLowerCase() === next.toLowerCase());
}
