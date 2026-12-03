/**
 * Asset Oracle Verify: outcome verification for partner applications (pilot).
 *
 * Pure helpers only: request validation, access rules and the public response shape. No network or database access
 * here, so it can be tested without a database. Storage lives in verifyStore.ts, the HTTP routes in routes/verify.ts.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { marketProposalSchema } from "./marketValidation.js";
import type { VerifyEvidence } from "./verifyResolution.js";

/** Every state a stored request can be in. A request that fails validation is never stored (the API answers 400). */
export const VERIFY_STATUSES = ["ACCEPTED", "AWAITING_EVIDENCE", "VOTING", "PROPOSED", "DISPUTED", "FINAL", "CANCELLED"] as const;
export type VerifyStatus = (typeof VERIFY_STATUSES)[number];
/** States that still count towards a partner's open-request limit. */
export const OPEN_VERIFY_STATUSES: readonly VerifyStatus[] = ["ACCEPTED", "AWAITING_EVIDENCE", "VOTING", "PROPOSED", "DISPUTED"];

export function isVerifyStatus(value: unknown): value is VerifyStatus {
  return typeof value === "string" && (VERIFY_STATUSES as readonly string[]).includes(value);
}

/** The challenge window when a partner does not choose one, and its allowed range. */
export const DEFAULT_CHALLENGE_WINDOW_HOURS = 24;
export const MIN_CHALLENGE_WINDOW_HOURS = 1;
export const MAX_CHALLENGE_WINDOW_HOURS = 168;
/** How soon and how far ahead a question may ask to be resolved. */
export const MIN_RESOLVE_LEAD_MS = 10 * 60_000;
export const MAX_RESOLVE_HORIZON_MS = 400 * 24 * 3_600_000;
/** Open (not final, not cancelled) requests a partner may have at once during the pilot, unless configured. */
export const DEFAULT_MAX_OPEN_REQUESTS = 100;

export type VerifyCategory = "Digital Assets" | "Sports" | "Economics" | "RWA" | "Regional";

/** The API takes the same lowercase category names as GET /v1/markets. */
const CATEGORY_NAMES: Record<string, VerifyCategory> = {
  "digital assets": "Digital Assets",
  crypto: "Digital Assets",
  sports: "Sports",
  economics: "Economics",
  rwa: "RWA",
  regional: "Regional",
};

export function normalizeVerifyCategory(value: string): VerifyCategory | null {
  return CATEGORY_NAMES[value.trim().toLowerCase()] ?? null;
}

const PRIVATE_IPV4 = [
  /^0\./, /^10\./, /^127\./, /^169\.254\./, /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

/**
 * A callback address we are willing to call later: https only, a public host name, no credentials, no private or
 * loopback addresses written as literals. (Delivery re-checks the resolved address before each call.)
 */
export function isSafeCallbackUrl(value: string): boolean {
  if (value.length > 500) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host || host.startsWith("[") || host.includes(":")) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && PRIVATE_IPV4.some((pattern) => pattern.test(host))) return false;
  return host.includes(".");
}

const verifyRequestSchema = z.object({
  externalId: z.string().trim().min(1, "externalId is required").max(100, "externalId cannot exceed 100 characters")
    .regex(/^[A-Za-z0-9._:-]+$/, "externalId may contain letters, digits and . _ : - only"),
  question: z.string(),
  rules: z.string(),
  category: z.string().trim().min(1, "category is required"),
  sport: z.string().optional(),
  resolutionRule: z.record(z.string(), z.unknown()),
  resolveAfter: z.string().datetime({ offset: true, message: "Use a valid ISO 8601 resolveAfter time with timezone" }),
  callbackUrl: z.string().optional(),
  challengeWindowHours: z.number().int("challengeWindowHours must be a whole number")
    .min(MIN_CHALLENGE_WINDOW_HOURS, `challengeWindowHours must be at least ${MIN_CHALLENGE_WINDOW_HOURS}`)
    .max(MAX_CHALLENGE_WINDOW_HOURS, `challengeWindowHours cannot exceed ${MAX_CHALLENGE_WINDOW_HOURS}`)
    .optional(),
});

export type VerifyIssue = { path: string; message: string };

export type VerifyRequestInput = {
  externalId: string;
  question: string;
  rules: string;
  category: VerifyCategory;
  sport: string | null;
  resolutionRule: Record<string, unknown>;
  resolveAfter: string;
  callbackUrl: string | null;
  challengeWindowSeconds: number;
};

/** Field names in the market proposal schema → the names partners send. */
function partnerPath(path: readonly PropertyKey[]): string {
  const [head, ...rest] = path.map(String);
  const mapped = head === "description" ? "rules" : head === "resolvesAt" ? "resolveAfter" : head;
  return [mapped, ...rest].filter(Boolean).join(".");
}

/**
 * Validates a partner's question with the same rules as a market proposal (supported provider for the category,
 * provider query fields, metric, comparison), plus the Verify-specific fields. Returns the cleaned request or the
 * issues to send back.
 */
export function parseVerifyRequest(body: unknown, now: number = Date.now()):
  { ok: true; value: VerifyRequestInput } | { ok: false; issues: VerifyIssue[] } {
  const base = verifyRequestSchema.safeParse(body);
  if (!base.success) {
    return { ok: false, issues: base.error.issues.map((issue) => ({ path: issue.path.map(String).join("."), message: issue.message })) };
  }
  const input = base.data;
  const issues: VerifyIssue[] = [];

  const category = normalizeVerifyCategory(input.category);
  if (!category) issues.push({ path: "category", message: "category must be one of: digital assets, sports, economics, rwa, regional" });

  const resolveAfterMs = Date.parse(input.resolveAfter);
  if (resolveAfterMs < now + MIN_RESOLVE_LEAD_MS) issues.push({ path: "resolveAfter", message: "resolveAfter must be at least 10 minutes in the future" });
  if (resolveAfterMs > now + MAX_RESOLVE_HORIZON_MS) issues.push({ path: "resolveAfter", message: "resolveAfter cannot be more than 400 days ahead" });

  const observationTime = input.resolutionRule.observationTime;
  if (typeof observationTime === "string" && Number.isFinite(Date.parse(observationTime)) && Date.parse(observationTime) > resolveAfterMs) {
    issues.push({ path: "resolutionRule.observationTime", message: "observationTime cannot be after resolveAfter" });
  }

  const callbackUrl = input.callbackUrl?.trim() || null;
  if (callbackUrl && !isSafeCallbackUrl(callbackUrl)) {
    issues.push({ path: "callbackUrl", message: "callbackUrl must be a public https address" });
  }

  if (category) {
    // A partner question has no staking period, so the proposal schema's closing time is set just ahead of now;
    // only its other checks (question, rules, provider, query, metric, resolve time) apply.
    const proposal = marketProposalSchema.safeParse({
      question: input.question,
      description: input.rules,
      category,
      ...(input.sport ? { sport: input.sport } : {}),
      closesAt: new Date(now + 5 * 60_000).toISOString(),
      resolvesAt: input.resolveAfter,
      resolutionRule: input.resolutionRule,
    });
    if (!proposal.success) {
      for (const issue of proposal.error.issues) {
        const path = partnerPath(issue.path);
        if (path === "closesAt") continue;
        const message = path === "resolveAfter" && /after the closing time/i.test(issue.message)
          ? "resolveAfter must be at least 10 minutes in the future"
          : issue.message;
        if (!issues.some((existing) => existing.path === path && existing.message === message)) issues.push({ path, message });
      }
    }
  }

  if (issues.length || !category) return { ok: false, issues };
  return {
    ok: true,
    value: {
      externalId: input.externalId,
      question: input.question.trim(),
      rules: input.rules.trim(),
      category,
      sport: input.sport ?? null,
      resolutionRule: input.resolutionRule,
      resolveAfter: new Date(resolveAfterMs).toISOString(),
      callbackUrl,
      challengeWindowSeconds: (input.challengeWindowHours ?? DEFAULT_CHALLENGE_WINDOW_HOURS) * 3_600,
    },
  };
}

export function newVerifyRequestId(): string {
  return `vr_${randomBytes(18).toString("base64url")}`;
}

export function isVerifyRequestId(value: string): boolean {
  return /^vr_[A-Za-z0-9_-]{16,40}$/.test(value);
}

/** Wallets enrolled in the pilot, from VERIFY_PARTNER_WALLETS (comma-separated). */
export function partnerWallets(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env.VERIFY_PARTNER_WALLETS ?? "").split(",").map((wallet) => wallet.trim().toLowerCase()).filter((wallet) => /^0x[0-9a-f]{40}$/.test(wallet)));
}

export function maxOpenRequests(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.VERIFY_MAX_OPEN_REQUESTS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_OPEN_REQUESTS;
}

export type VerifyAccess = { ok: true } | { ok: false; status: number; code: string; error: string };

/**
 * Who may use Verify. It is off unless VERIFY_ENABLED=true, testnet-only unless VERIFY_MAINNET_ENABLED=true, and only
 * for API keys whose wallet is listed in VERIFY_PARTNER_WALLETS.
 */
export function verifyAccess(input: { env?: NodeJS.ProcessEnv; network: string; wallet: string | null }): VerifyAccess {
  const env = input.env ?? process.env;
  if (env.VERIFY_ENABLED !== "true") {
    return { ok: false, status: 503, code: "VERIFY_DISABLED", error: "Asset Oracle Verify is not available yet." };
  }
  if (input.network !== "testnet" && env.VERIFY_MAINNET_ENABLED !== "true") {
    return { ok: false, status: 503, code: "VERIFY_DISABLED", error: "Asset Oracle Verify is available on testnet only during the pilot." };
  }
  if (!input.wallet) {
    return { ok: false, status: 401, code: "BAD_KEY", error: "This API key is not valid or was revoked." };
  }
  if (!partnerWallets(env).has(input.wallet.toLowerCase())) {
    return { ok: false, status: 403, code: "NOT_A_PARTNER", error: "This key's wallet is not enrolled in the Verify pilot. Contact support@assetoracleapp.xyz to join." };
  }
  return { ok: true };
}

/** A stored request as the database returns it. */
export type VerifyRequestRow = {
  id: string;
  external_id: string;
  status: string;
  question: string;
  rules: string;
  category: string;
  sport: string | null;
  resolution_rule: Record<string, unknown>;
  resolve_after: Date | string;
  challenge_window_seconds: number;
  callback_url: string | null;
  outcome: string | null;
  evidence_hash: string | null;
  status_reason: string | null;
  chain_id: number;
  created_at: Date | string;
  updated_at: Date | string;
  proposed_at: Date | string | null;
  finalized_at: Date | string | null;
  cancelled_at: Date | string | null;
  /** The provider reading and recommendation validators review (null until collected, or when decided by hand). */
  evidence?: VerifyEvidence | null;
};

/** A validator vote as stored. */
export type VerifyVoteRow = {
  validator_address: string;
  round: string;
  outcome: string;
  evidence_hash: string;
  source_url: string | null;
  recorded_at: Date | string;
};

/** The partner's dispute, if one was filed. */
export type VerifyDisputeRow = {
  reason: string;
  evidence_url: string | null;
  filed_at: Date | string;
  decided_at: Date | string | null;
  decision: string | null;
};

const iso = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

/** What partners see. The partner wallet, API key and internal columns are never returned. */
export function publicVerifyRequest(row: VerifyRequestRow, extras: { votes?: VerifyVoteRow[]; dispute?: VerifyDisputeRow | null } = {}) {
  const evidence = row.evidence ?? null;
  return {
    id: row.id,
    externalId: row.external_id,
    status: row.status,
    question: row.question,
    rules: row.rules,
    category: row.category,
    sport: row.sport,
    resolutionRule: row.resolution_rule,
    resolveAfter: iso(row.resolve_after),
    challengeWindowHours: row.challenge_window_seconds / 3_600,
    callbackUrl: row.callback_url,
    outcome: row.outcome,
    evidenceHash: row.evidence_hash,
    statusReason: row.status_reason,
    chainId: row.chain_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    proposedAt: iso(row.proposed_at),
    finalizedAt: iso(row.finalized_at),
    cancelledAt: iso(row.cancelled_at),
    evidence: evidence ? {
      provider: evidence.provider,
      sourceUrl: evidence.sourceUrl,
      retrievedAt: evidence.retrievedAt,
      metric: evidence.metric,
      observedValue: evidence.observedValue,
      comparison: evidence.comparison,
      targetValue: evidence.targetValue,
      proposedOutcome: evidence.proposedOutcome,
      evidenceHash: evidence.evidenceHash,
      payload: evidence.payload,
    } : null,
    votes: (extras.votes ?? []).map((vote) => ({
      validator: vote.validator_address,
      round: vote.round,
      outcome: vote.outcome,
      sourceUrl: vote.source_url,
      recordedAt: iso(vote.recorded_at),
    })),
    dispute: extras.dispute ? {
      reason: extras.dispute.reason,
      evidenceUrl: extras.dispute.evidence_url,
      filedAt: iso(extras.dispute.filed_at),
      decidedAt: iso(extras.dispute.decided_at),
      decision: extras.dispute.decision,
    } : null,
  };
}

/** A partner's dispute: a reason (10 to 1000 characters) and an optional public https link to their evidence. */
export function parseDisputeRequest(body: unknown): { ok: true; reason: string; evidenceUrl: string | null } | { ok: false; issues: VerifyIssue[] } {
  const parsed = z.object({
    reason: z.string().trim().min(10, "reason must be at least 10 characters").max(1000, "reason cannot exceed 1000 characters"),
    evidenceUrl: z.string().optional(),
  }).safeParse(body);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String).join("."), message: issue.message })) };
  }
  const evidenceUrl = parsed.data.evidenceUrl?.trim() || null;
  if (evidenceUrl && !isSafeCallbackUrl(evidenceUrl)) {
    return { ok: false, issues: [{ path: "evidenceUrl", message: "evidenceUrl must be a public https address" }] };
  }
  return { ok: true, reason: parsed.data.reason, evidenceUrl };
}
