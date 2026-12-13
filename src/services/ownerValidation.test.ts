import { test } from "node:test";
import assert from "node:assert/strict";
import { OPEN_PARTNER_STATUSES, partnerQueueItem } from "./ownerValidation.js";
import type { VerifyRequestRow, VerifyVoteRow } from "./verifyRequests.js";

const row = (status: string, extra: Partial<VerifyRequestRow> = {}): VerifyRequestRow => ({
  id: "vrq_1", external_id: "p-1", status, question: "Will it rain?", rules: "", category: "weather", sport: null,
  resolution_rule: {}, resolve_after: "2026-12-12T00:00:00Z", challenge_window_seconds: 7_200, callback_url: null,
  outcome: null, evidence_hash: null, status_reason: null, chain_id: 42420, created_at: "2026-12-11T00:00:00Z",
  updated_at: "2026-12-12T00:00:00Z", proposed_at: null, finalized_at: null, cancelled_at: null, ...extra,
});
const vote = (validator: string, round: string): VerifyVoteRow => ({
  validator_address: validator, round, outcome: "YES", evidence_hash: "0x", source_url: null, recorded_at: "2026-12-12T01:00:00Z",
});

test("finished partner questions are not in the open list", () => {
  assert.ok(!(OPEN_PARTNER_STATUSES as readonly string[]).includes("FINAL"));
  assert.ok(!(OPEN_PARTNER_STATUSES as readonly string[]).includes("CANCELLED"));
});

test("counts only the votes of the round now running", () => {
  const votes = [vote("0xA", "resolution"), vote("0xB", "resolution"), vote("0xC", "dispute")];
  assert.equal(partnerQueueItem(row("VOTING"), votes, null, 5).votes, 2);
  const disputed = partnerQueueItem(row("DISPUTED"), votes, { reason: "x", evidence_url: null, filed_at: "2026-12-12T02:00:00Z", decided_at: null, decision: null }, 5);
  assert.equal(disputed.votes, 1);
  assert.deepEqual(disputed.voters, ["0xc"]);
  assert.equal(disputed.disputeFiledAt, "2026-12-12T02:00:00.000Z");
});

test("a proposed result shows when its challenge window ends", () => {
  const item = partnerQueueItem(row("PROPOSED", { outcome: "YES", proposed_at: "2026-12-12T00:00:00Z" }), [], null, 5);
  assert.equal(item.proposedOutcome, "YES");
  assert.equal(item.challengeEndsAt, "2026-12-12T02:00:00.000Z");
});
