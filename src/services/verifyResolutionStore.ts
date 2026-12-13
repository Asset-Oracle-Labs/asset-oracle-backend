import { database } from "../config/database.js";
import { VERIFY_COLUMNS } from "./verifyStore.js";
import { queueCallback } from "./verifyCallbackQueue.js";
import type { VerifyDisputeRow, VerifyRequestRow, VerifyVoteRow } from "./verifyRequests.js";
import { verifyValidators, verifyVotesToDecide } from "./verifyValidatorSet.js";
import {
  VOTING_DEADLINE_MS, canDispute, invalidDecision, tallyVotes, voteDeadlocked, voteEvidenceHash,
  type VerifyEvidence, type VerifyOutcome, type VoteRecord,
} from "./verifyResolution.js";

/**
 * Asset Oracle Verify: storage for the resolution phase (evidence, validator votes, disputes, finalization).
 * Every state change is a guarded UPDATE (or a transaction with a row lock), so two workers or two validators acting
 * at the same moment can never move a request twice.
 */

/** Moves ACCEPTED requests whose resolveAfter has arrived to AWAITING_EVIDENCE. */
export async function claimDueRequests(limit: number): Promise<number> {
  const r = await database.query(
    `UPDATE verify_requests SET status='AWAITING_EVIDENCE', updated_at=NOW()
     WHERE id IN (SELECT id FROM verify_requests WHERE status='ACCEPTED' AND resolve_after <= NOW()
                  ORDER BY resolve_after LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id`, [limit]);
  return r.rowCount ?? 0;
}

export type AwaitingEvidenceRow = {
  id: string; question: string; category: string; resolution_rule: Record<string, unknown>;
  resolve_after: Date | string; last_evidence_attempt_at: Date | string | null;
};

export async function listAwaitingEvidence(limit: number): Promise<AwaitingEvidenceRow[]> {
  const r = await database.query(
    `SELECT id, question, category, resolution_rule, resolve_after, last_evidence_attempt_at
     FROM verify_requests WHERE status='AWAITING_EVIDENCE' ORDER BY resolve_after LIMIT $1`, [limit]);
  return r.rows as AwaitingEvidenceRow[];
}

export async function recordEvidenceAttemptFailure(id: string, reason: string): Promise<void> {
  await database.query(
    `UPDATE verify_requests SET evidence_attempts = evidence_attempts + 1, last_evidence_attempt_at=NOW(),
       last_evidence_error=$2, updated_at=NOW()
     WHERE id=$1 AND status='AWAITING_EVIDENCE'`, [id, reason.slice(0, 500)]);
}

/** Opens voting: with the provider's evidence, or (evidence null) for validators to decide from their own sources. */
export async function startVoting(id: string, evidence: VerifyEvidence | null, reason: string | null): Promise<boolean> {
  const r = await database.query(
    `UPDATE verify_requests SET status='VOTING', evidence=$2::jsonb, status_reason=$3, voting_started_at=NOW(),
       evidence_attempts = evidence_attempts + 1, last_evidence_attempt_at=NOW(), last_evidence_error=NULL, updated_at=NOW()
     WHERE id=$1 AND status='AWAITING_EVIDENCE'`, [id, evidence ? JSON.stringify(evidence) : null, reason]);
  return (r.rowCount ?? 0) === 1;
}

/** Proposed results whose challenge window has ended become FINAL. Returns the IDs finalized. */
export async function finalizeDueRequests(): Promise<string[]> {
  const r = await database.query(
    `UPDATE verify_requests SET status='FINAL', finalized_at=NOW(), updated_at=NOW()
     WHERE status='PROPOSED' AND proposed_at + make_interval(secs => challenge_window_seconds) <= NOW()
     RETURNING id`);
  return r.rows.map((row: { id: string }) => row.id);
}

/** Disputes validators did not decide within 7 days end the request as INVALID. Returns the IDs ended. */
export async function timeoutDisputes(): Promise<string[]> {
  const r = await database.query(
    `UPDATE verify_requests r SET status='FINAL', outcome='INVALID', finalized_at=NOW(), updated_at=NOW(),
       status_reason='Validators did not decide the dispute within 7 days, so the result is INVALID.'
     FROM verify_disputes d
     WHERE d.request_id = r.id AND r.status='DISPUTED' AND d.decided_at IS NULL AND d.filed_at <= NOW() - INTERVAL '7 days'
     RETURNING r.id`);
  return r.rows.map((row: { id: string }) => row.id);
}

export async function listVotes(requestIds: string[]): Promise<Map<string, VerifyVoteRow[]>> {
  const byRequest = new Map<string, VerifyVoteRow[]>();
  if (requestIds.length === 0) return byRequest;
  const r = await database.query(
    `SELECT request_id, validator_address, round, outcome, evidence_hash, source_url, recorded_at
     FROM verify_votes WHERE request_id = ANY($1::text[]) ORDER BY recorded_at`, [requestIds]);
  for (const row of r.rows as (VerifyVoteRow & { request_id: string })[]) {
    const list = byRequest.get(row.request_id) ?? [];
    list.push(row);
    byRequest.set(row.request_id, list);
  }
  return byRequest;
}

export async function getDispute(requestId: string): Promise<VerifyDisputeRow | null> {
  const r = await database.query(
    `SELECT reason, evidence_url, filed_at, decided_at, decision FROM verify_disputes WHERE request_id=$1`, [requestId]);
  return (r.rows[0] as VerifyDisputeRow | undefined) ?? null;
}

/** The owner's Validation page: every partner question not finished yet (not FINAL or CANCELLED), oldest first. */
export async function listOpenRequestsForOwner(limit: number): Promise<{ row: VerifyRequestRow; votes: VerifyVoteRow[]; dispute: VerifyDisputeRow | null }[]> {
  const r = await database.query(
    `SELECT ${VERIFY_COLUMNS} FROM verify_requests
     WHERE status IN ('ACCEPTED','AWAITING_EVIDENCE','VOTING','PROPOSED','DISPUTED')
     ORDER BY created_at ASC
     LIMIT $1`, [limit]);
  const rows = r.rows as VerifyRequestRow[];
  const votes = await listVotes(rows.map((row) => row.id));
  const disputes = new Map<string, VerifyDisputeRow>();
  if (rows.length) {
    const d = await database.query(
      `SELECT request_id, reason, evidence_url, filed_at, decided_at, decision FROM verify_disputes WHERE request_id = ANY($1::text[])`,
      [rows.map((row) => row.id)]);
    for (const row of d.rows as (VerifyDisputeRow & { request_id: string })[]) disputes.set(row.request_id, row);
  }
  return rows.map((row) => ({ row, votes: votes.get(row.id) ?? [], dispute: disputes.get(row.id) ?? null }));
}

/** Requests validators work on: waiting for votes or in dispute first, then recent proposed and final ones. */
export async function listRequestsForValidators(limit: number): Promise<{ row: VerifyRequestRow; votes: VerifyVoteRow[]; dispute: VerifyDisputeRow | null }[]> {
  const r = await database.query(
    `SELECT ${VERIFY_COLUMNS} FROM verify_requests
     WHERE status IN ('VOTING','DISPUTED','AWAITING_EVIDENCE','PROPOSED') OR (status='FINAL' AND finalized_at > NOW() - INTERVAL '7 days')
     ORDER BY CASE status WHEN 'VOTING' THEN 0 WHEN 'DISPUTED' THEN 0 WHEN 'AWAITING_EVIDENCE' THEN 1 WHEN 'PROPOSED' THEN 2 ELSE 3 END, updated_at DESC
     LIMIT $1`, [limit]);
  const rows = r.rows as VerifyRequestRow[];
  const votes = await listVotes(rows.map((row) => row.id));
  const disputes = new Map<string, VerifyDisputeRow>();
  if (rows.length) {
    const d = await database.query(
      `SELECT request_id, reason, evidence_url, filed_at, decided_at, decision FROM verify_disputes WHERE request_id = ANY($1::text[])`,
      [rows.map((row) => row.id)]);
    for (const row of d.rows as (VerifyDisputeRow & { request_id: string })[]) disputes.set(row.request_id, row);
  }
  return rows.map((row) => ({ row, votes: votes.get(row.id) ?? [], dispute: disputes.get(row.id) ?? null }));
}

export type VoteResult =
  | { ok: true; row: VerifyRequestRow; decided: boolean }
  | { ok: false; status: number; code: string; error: string };

/**
 * Records a validator's vote on a request in VOTING (resolution round) or DISPUTED (dispute round). When 2 validators
 * agree, the result is proposed and its challenge window starts (for a dispute, a new window starts).
 */
export async function recordValidatorVote(input: { requestId: string; validator: string; outcome: VerifyOutcome; sourceUrl: string }): Promise<VoteResult> {
  const validator = input.validator.toLowerCase();
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(`SELECT ${VERIFY_COLUMNS} FROM verify_requests WHERE id=$1 FOR UPDATE`, [input.requestId]);
    const row = locked.rows[0] as VerifyRequestRow | undefined;
    if (!row) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Request not found." };
    }
    const round = row.status === "VOTING" ? "resolution" : row.status === "DISPUTED" ? "dispute" : null;
    if (!round) {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, code: "NOT_VOTING", error: "This request is not open for validator votes." };
    }
    const voted = await client.query(
      `SELECT 1 FROM verify_votes WHERE request_id=$1 AND round=$2 AND validator_address=$3`, [row.id, round, validator]);
    if (voted.rows[0]) {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, code: "ALREADY_VOTED", error: "You have already voted on this request." };
    }
    const recommended = row.evidence ? { outcome: row.evidence.proposedOutcome, evidenceHash: row.evidence.evidenceHash } : null;
    const vote: VoteRecord = { validator, outcome: input.outcome, sourceUrl: input.sourceUrl };
    await client.query(
      `INSERT INTO verify_votes (request_id, round, validator_address, outcome, evidence_hash, source_url) VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.id, round, validator, input.outcome, voteEvidenceHash(vote, recommended), input.sourceUrl]);
    const roundVotes = await client.query(
      `SELECT validator_address, outcome, source_url FROM verify_votes WHERE request_id=$1 AND round=$2 ORDER BY recorded_at`, [row.id, round]);
    const cast: VoteRecord[] = roundVotes.rows.map((v: { validator_address: string; outcome: VerifyOutcome; source_url: string | null }) => ({
      validator: v.validator_address, outcome: v.outcome, sourceUrl: v.source_url ?? "",
    }));
    // Three of the five validators decide. If no outcome can reach three any more, waiting cannot
    // help, so the round ends at once as INVALID.
    const validatorCount = verifyValidators().length;
    const needed = verifyVotesToDecide(validatorCount);
    const agreed = tallyVotes(cast, recommended, needed);
    const split = !agreed && voteDeadlocked(cast, validatorCount, needed);
    const decision = agreed ?? (split ? invalidDecision(row.id, cast, "split") : null);
    let updated = row;
    if (decision) {
      if (round === "dispute") {
        await client.query(`UPDATE verify_disputes SET decided_at=NOW(), decision=$2 WHERE request_id=$1`, [row.id, decision.outcome]);
      }
      const reason = split
        ? `Validators split so that no answer can reach 3 of 5 votes, so the result is INVALID.${round === "dispute" ? " A new challenge window has started." : ""}`
        : round === "dispute"
          ? (decision.outcome === row.outcome ? "Dispute decided: the result was upheld. A new challenge window has started."
            : "Dispute decided: the result was changed. A new challenge window has started.")
          : null;
      const u = await client.query(
        `UPDATE verify_requests SET status='PROPOSED', outcome=$2, evidence_hash=$3, proposed_at=NOW(), status_reason=$4, updated_at=NOW()
         WHERE id=$1 RETURNING ${VERIFY_COLUMNS}`, [row.id, decision.outcome, decision.evidenceHash, reason]);
      updated = u.rows[0] as VerifyRequestRow;
      // Tell the partner (if it gave a callback URL) in the same transaction, so a proposal is never missed.
      await queueCallback(client, row.id, "result.proposed");
    }
    await client.query("COMMIT");
    return { ok: true, row: updated, decided: Boolean(decision) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export type DisputeResult = { ok: true; row: VerifyRequestRow } | { ok: false; status: number; code: string; error: string };

/** The partner disputes a proposed result: once, inside the challenge window. Validators then vote again. */
export async function fileDispute(input: { wallet: string; requestId: string; chainId: number; reason: string; evidenceUrl: string | null }): Promise<DisputeResult> {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      `SELECT ${VERIFY_COLUMNS} FROM verify_requests WHERE id=$1 AND partner_wallet=$2 AND chain_id=$3 FOR UPDATE`, [input.requestId, input.wallet.toLowerCase(), input.chainId]);
    const row = locked.rows[0] as VerifyRequestRow | undefined;
    if (!row) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Request not found." };
    }
    const existing = await client.query(`SELECT 1 FROM verify_disputes WHERE request_id=$1`, [row.id]);
    const check = canDispute({
      status: row.status, proposedAt: row.proposed_at, windowSeconds: row.challenge_window_seconds, alreadyDisputed: Boolean(existing.rows[0]),
    });
    if (!check.ok) {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, code: check.code, error: check.error };
    }
    await client.query(`INSERT INTO verify_disputes (request_id, reason, evidence_url) VALUES ($1,$2,$3)`, [row.id, input.reason, input.evidenceUrl]);
    const u = await client.query(
      `UPDATE verify_requests SET status='DISPUTED', status_reason='Disputed by the partner; validators are reviewing.', updated_at=NOW()
       WHERE id=$1 RETURNING ${VERIFY_COLUMNS}`, [row.id]);
    await queueCallback(client, row.id, "result.disputed");
    await client.query("COMMIT");
    return { ok: true, row: u.rows[0] as VerifyRequestRow };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * First-round deadline: questions still in VOTING 48 hours after voting opened are proposed as INVALID (the partner
 * can still dispute within the challenge window). One transaction per question. Returns the IDs proposed.
 */
export async function proposeOverdueVotes(limit: number): Promise<string[]> {
  const proposed: string[] = [];
  for (let i = 0; i < limit; i++) {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        `SELECT id FROM verify_requests WHERE status='VOTING' AND voting_started_at <= NOW() - make_interval(secs => $1)
         ORDER BY voting_started_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [VOTING_DEADLINE_MS / 1000]);
      const id = (locked.rows[0] as { id: string } | undefined)?.id;
      if (!id) {
        await client.query("ROLLBACK");
        break;
      }
      const votes = await client.query(
        `SELECT validator_address, outcome, source_url FROM verify_votes WHERE request_id=$1 AND round='resolution'`, [id]);
      const decision = invalidDecision(id, votes.rows.map((v: { validator_address: string; outcome: VerifyOutcome; source_url: string | null }) => ({
        validator: v.validator_address, outcome: v.outcome, sourceUrl: v.source_url ?? "",
      })), "deadline");
      await client.query(
        `UPDATE verify_requests SET status='PROPOSED', outcome='INVALID', evidence_hash=$2, proposed_at=NOW(), updated_at=NOW(),
           status_reason='Three validators did not agree within 48 hours, so the result is proposed as INVALID.'
         WHERE id=$1 AND status='VOTING'`, [id, decision.evidenceHash]);
      await queueCallback(client, id, "result.proposed");
      await client.query("COMMIT");
      proposed.push(id);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return proposed;
}

/** Questions waiting for first-round votes, for reminders. */
export async function listVotingRequests(limit: number): Promise<{ id: string; question: string; voting_started_at: Date | string }[]> {
  const r = await database.query(
    `SELECT id, question, voting_started_at FROM verify_requests WHERE status='VOTING' AND voting_started_at IS NOT NULL
     ORDER BY voting_started_at LIMIT $1`, [limit]);
  return r.rows as { id: string; question: string; voting_started_at: Date | string }[];
}
