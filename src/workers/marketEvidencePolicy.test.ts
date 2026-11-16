import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIDENCE_GRACE_MS, selectEvidenceEligibleProposals } from "./marketEvidencePolicy.js";

test("evidence selection includes approved manual and automated proposals until resolution", () => {
  const now = Date.parse("2026-11-12T12:00:00.000Z");
  const proposals = [
    { id: "manual", origin: "MANUAL", status: "APPROVED", resolvesAt: "2026-11-14T00:00:00.000Z" },
    { id: "automated", origin: "AUTOMATED", status: "APPROVED", resolvesAt: "2026-11-13T00:00:00.000Z" },
    { id: "pending", origin: "AUTOMATED", status: "PENDING_APPROVAL", resolvesAt: "2026-11-15T00:00:00.000Z" },
    { id: "resolved", origin: "MANUAL", status: "APPROVED", resolvesAt: "2026-11-11T00:00:00.000Z" },
  ];
  assert.deepEqual(
    selectEvidenceEligibleProposals(proposals, now).map((proposal) => proposal.id),
    ["automated", "manual"],
  );
});

test("evidence selection skips markets whose observation time has not arrived, so they cannot use up a slot", () => {
  const now = Date.parse("2026-11-12T12:00:00.000Z");
  const rule = (observationTime: string, sourceId = "coingecko") => ({ sourceId, observationTime });
  const proposals = [
    { id: "ready", status: "APPROVED", resolvesAt: "2026-11-12T18:00:00.000Z", resolutionRule: rule("2026-11-12T11:00:00.000Z") },
    { id: "not-ready", status: "APPROVED", resolvesAt: "2026-11-12T18:00:00.000Z", resolutionRule: rule("2026-11-12T15:00:00.000Z") },
    { id: "human", status: "APPROVED", resolvesAt: "2026-11-12T18:00:00.000Z", resolutionRule: rule("2026-11-12T11:00:00.000Z", "human-validation") },
  ];
  assert.deepEqual(selectEvidenceEligibleProposals(proposals, now).map((proposal) => proposal.id), ["ready"]);
});

test("evidence selection still collects when observation and resolution time are the same moment", () => {
  const moment = "2026-11-12T12:00:00.000Z";
  const proposal = { id: "same", status: "APPROVED", resolvesAt: moment, resolutionRule: { sourceId: "coingecko", observationTime: moment } };
  assert.equal(selectEvidenceEligibleProposals([proposal], Date.parse(moment) - 60_000).length, 0);
  assert.equal(selectEvidenceEligibleProposals([proposal], Date.parse(moment) + 60_000).length, 1);
  assert.equal(selectEvidenceEligibleProposals([proposal], Date.parse(moment) + EVIDENCE_GRACE_MS + 60_000).length, 0);
});
