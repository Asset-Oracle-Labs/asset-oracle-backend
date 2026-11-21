/**
 * Asset Oracle Verify: resolution rules for partner questions (pilot). Pure, so they can be tested.
 *
 * The same rules as Mainnet Market Manager V4, applied in the backend:
 * - a majority of Verify's validators decides a question (and a dispute): 2 of 3, 3 of 5;
 * - the proposed result waits out the question's challenge window;
 * - the partner may dispute once, inside the window; the dispute decision starts a new window;
 * - a dispute not decided within 7 days ends the question as INVALID.
 */
import { keccak256, toBytes } from "viem";
import { canonicalEvidencePayload, evidenceFingerprint } from "./evidenceFingerprint.js";
import { evaluateResolutionRule, type ResolutionComparison } from "./marketResolutionValidation.js";

export const VERIFY_OUTCOMES = ["YES", "NO", "INVALID"] as const;
export type VerifyOutcome = (typeof VERIFY_OUTCOMES)[number];
export type VoteRound = "resolution" | "dispute";

/** Matching votes needed with 3 validators. The live number is a majority of Verify's validators (verifyValidatorSet). */
export const VOTES_TO_DECIDE = 2;
/** A dispute that validators have not decided within this time ends the question as INVALID. */
export const DISPUTE_TIMEOUT_MS = 7 * 24 * 3_600_000;
/** If no evidence could be collected this long after resolveAfter, validators are asked to decide by hand. */
export const EVIDENCE_MANUAL_AFTER_MS = 6 * 3_600_000;
/** Minutes between evidence attempts for one question. */
export const EVIDENCE_RETRY_MS = 10 * 60_000;

export function isVerifyOutcome(value: unknown): value is VerifyOutcome {
  return typeof value === "string" && (VERIFY_OUTCOMES as readonly string[]).includes(value);
}

/** A provider value as a finite number, or null (the same test the market resolution step applies). */
export function numericEvidenceValue(value: unknown): number | null {
  const candidate = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value)
    : typeof value === "object" && value !== null && "value" in value ? Number((value as { value: unknown }).value)
    : NaN;
  return Number.isFinite(candidate) ? candidate : null;
}

export type VerifyEvidence = {
  provider: string;
  sourceUrl: string;
  retrievedAt: string;
  metric: string;
  observedValue: number;
  comparison: ResolutionComparison;
  targetValue: number;
  proposedOutcome: "YES" | "NO";
  contentHash: string;
  evidenceHash: `0x${string}`;
  /** The exact text the evidence hash is the hash of, so anyone can check it. */
  payload: string;
};

/**
 * Turns a provider reading into the recommendation validators review: the outcome the rule gives, and the same
 * evidence fingerprint markets commit on-chain. Returns null when the reading holds no usable number.
 */
export function buildVerifyEvidence(reading: {
  provider: string; sourceUrl: string; retrievedAt: string | Date; metric: string; normalizedValue: unknown; contentHash: string;
}, rule: { comparison: ResolutionComparison; targetValue: number }): VerifyEvidence | null {
  const observedValue = numericEvidenceValue(reading.normalizedValue);
  if (observedValue === null || !Number.isFinite(rule.targetValue)) return null;
  const proposedOutcome = evaluateResolutionRule(observedValue, rule.comparison, rule.targetValue);
  const input = {
    provider: reading.provider,
    sourceUrl: reading.sourceUrl,
    retrievedAt: reading.retrievedAt,
    metric: reading.metric,
    observedValue,
    comparison: rule.comparison,
    targetValue: rule.targetValue,
    proposedOutcome,
    contentHash: reading.contentHash,
  };
  return {
    provider: reading.provider.trim().toLowerCase(),
    sourceUrl: reading.sourceUrl.trim(),
    retrievedAt: new Date(reading.retrievedAt).toISOString(),
    metric: reading.metric.trim(),
    observedValue,
    comparison: rule.comparison,
    targetValue: rule.targetValue,
    proposedOutcome,
    contentHash: reading.contentHash.trim().toLowerCase().replace(/^0x/, ""),
    evidenceHash: evidenceFingerprint(input),
    payload: canonicalEvidencePayload(input),
  };
}

export type VoteRecord = { validator: string; outcome: VerifyOutcome; sourceUrl: string };
export type Decision = { outcome: VerifyOutcome; deciders: string[]; evidenceHash: `0x${string}` };

/**
 * The decision once 2 validators agree on an outcome, else null. Each validator counts once. The decision's evidence
 * hash is the recommendation's when the decided outcome matches it; otherwise a hash of the deciding validators'
 * sources, so a hand-decided result still commits to what it was based on.
 */
export function tallyVotes(votes: readonly VoteRecord[], recommended: { outcome: string; evidenceHash: string } | null, votesToDecide: number = VOTES_TO_DECIDE): Decision | null {
  const byValidator = new Map<string, VoteRecord>();
  for (const vote of votes) {
    const key = vote.validator.toLowerCase();
    if (!byValidator.has(key)) byValidator.set(key, vote);
  }
  for (const outcome of VERIFY_OUTCOMES) {
    const agreeing = [...byValidator.values()].filter((vote) => vote.outcome === outcome);
    if (agreeing.length < votesToDecide) continue;
    const deciders = agreeing.map((vote) => vote.validator.toLowerCase()).sort();
    const evidenceHash = recommended && recommended.outcome === outcome && /^0x[0-9a-fA-F]{64}$/.test(recommended.evidenceHash)
      ? (recommended.evidenceHash.toLowerCase() as `0x${string}`)
      : keccak256(toBytes(JSON.stringify({
          format: "asset-oracle-verify-manual-v1",
          outcome,
          sources: agreeing.map((vote) => ({ validator: vote.validator.toLowerCase(), sourceUrl: vote.sourceUrl.trim() }))
            .sort((a, b) => a.validator.localeCompare(b.validator)),
        })));
    return { outcome, deciders, evidenceHash };
  }
  return null;
}

/** First-round deadline: no majority this long after voting opened → the result is proposed as INVALID. */
export const VOTING_DEADLINE_MS = 48 * 3_600_000;
/** Telegram reminders to validators while a question waits for votes. */
export const VOTING_REMINDERS_MS = [24 * 3_600_000, 40 * 3_600_000] as const;

/**
 * True when no outcome can reach a majority any more, even if every validator who has not voted yet agrees with
 * it (3 validators: YES, NO and INVALID all cast). Waiting cannot help, so the round ends as INVALID at once.
 */
export function voteDeadlocked(votes: readonly VoteRecord[], validatorCount: number, votesToDecide: number = Math.max(2, Math.floor(validatorCount / 2) + 1)): boolean {
  const byValidator = new Map<string, VerifyOutcome>();
  for (const vote of votes) if (!byValidator.has(vote.validator.toLowerCase())) byValidator.set(vote.validator.toLowerCase(), vote.outcome);
  const remaining = Math.max(0, validatorCount - byValidator.size);
  return VERIFY_OUTCOMES.every((outcome) => [...byValidator.values()].filter((cast) => cast === outcome).length + remaining < votesToDecide);
}

/**
 * An INVALID decision when validators could not agree (`split`) or did not agree in time (`deadline`). Its evidence
 * hash commits to every vote cast, so the record shows exactly why the question was not answered.
 */
export function invalidDecision(requestId: string, votes: readonly VoteRecord[], reason: "split" | "deadline"): Decision {
  return {
    outcome: "INVALID",
    deciders: [],
    evidenceHash: keccak256(toBytes(JSON.stringify({
      format: "asset-oracle-verify-invalid-v1",
      requestId,
      reason,
      votes: votes.map((vote) => ({ validator: vote.validator.toLowerCase(), outcome: vote.outcome, sourceUrl: vote.sourceUrl.trim() }))
        .sort((a, b) => a.validator.localeCompare(b.validator)),
    }))),
  };
}

/** True once the first-round voting deadline has passed. */
export function votingDeadlinePassed(votingStartedAt: Date | string, now: number = Date.now()): boolean {
  return now >= new Date(votingStartedAt).getTime() + VOTING_DEADLINE_MS;
}

/** How many reminders are due by now (0, 1 or 2). Each is sent once, keyed by its number. */
export function remindersDue(votingStartedAt: Date | string, now: number = Date.now()): number {
  const waited = now - new Date(votingStartedAt).getTime();
  return VOTING_REMINDERS_MS.filter((after) => waited >= after).length;
}

/**
 * The evidence hash stored with one vote: the recommendation's when the vote agrees with it, otherwise a hash of
 * the validator's own source, so every vote records what it was based on.
 */
export function voteEvidenceHash(vote: VoteRecord, recommended: { outcome: string; evidenceHash: string } | null): `0x${string}` {
  if (recommended && recommended.outcome === vote.outcome && /^0x[0-9a-fA-F]{64}$/.test(recommended.evidenceHash)) {
    return recommended.evidenceHash.toLowerCase() as `0x${string}`;
  }
  return keccak256(toBytes(JSON.stringify({
    format: "asset-oracle-verify-vote-v1",
    validator: vote.validator.toLowerCase(),
    outcome: vote.outcome,
    sourceUrl: vote.sourceUrl.trim(),
  })));
}

/** True once the proposed result has waited out its challenge window. */
export function challengeWindowOver(proposedAt: Date | string, windowSeconds: number, now: number = Date.now()): boolean {
  return now >= new Date(proposedAt).getTime() + windowSeconds * 1000;
}

export type DisputeCheck = { ok: true } | { ok: false; code: string; error: string };

/** A partner may dispute a PROPOSED result once, before its challenge window ends. */
export function canDispute(input: {
  status: string; proposedAt: Date | string | null; windowSeconds: number; alreadyDisputed: boolean; now?: number;
}): DisputeCheck {
  if (input.alreadyDisputed) return { ok: false, code: "ALREADY_DISPUTED", error: "This request has already been disputed once." };
  if (input.status !== "PROPOSED" || !input.proposedAt) {
    return { ok: false, code: "NOT_DISPUTABLE", error: "Only a proposed result can be disputed." };
  }
  if (challengeWindowOver(input.proposedAt, input.windowSeconds, input.now)) {
    return { ok: false, code: "WINDOW_CLOSED", error: "The challenge window for this result has closed." };
  }
  return { ok: true };
}

/** True when an undecided dispute has passed the 7-day timeout. */
export function disputeTimedOut(filedAt: Date | string, now: number = Date.now()): boolean {
  return now >= new Date(filedAt).getTime() + DISPUTE_TIMEOUT_MS;
}

/** Whether to try the provider again now for a question still waiting for evidence. */
export function evidenceAttemptDue(lastAttemptAt: Date | string | null, now: number = Date.now()): boolean {
  return !lastAttemptAt || now - new Date(lastAttemptAt).getTime() >= EVIDENCE_RETRY_MS;
}

/** True when evidence collection has failed for long enough that validators should decide by hand. */
export function evidenceNeedsManualReview(resolveAfter: Date | string, now: number = Date.now()): boolean {
  return now - new Date(resolveAfter).getTime() >= EVIDENCE_MANUAL_AFTER_MS;
}
