import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIDENCE_GRACE_MS, selectEvidenceEligibleProposals, selectEvidenceMissedProposals, evidenceWindowMs } from "./marketEvidencePolicy.js";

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

test("missed proposals are only those past the bot window, recently, and provider-backed", () => {
  const now = Date.parse("2026-11-16T12:00:00Z");
  const h = 3_600_000;
  const make = (resolvesOffsetH: number, source = "coingecko", status = "APPROVED") => ({
    status,
    resolvesAt: new Date(now + resolvesOffsetH * h).toISOString(),
    resolutionRule: { sourceId: source, observationTime: new Date(now + resolvesOffsetH * h).toISOString() },
  });
  const result = selectEvidenceMissedProposals([
    make(-7), make(-2), make(5), make(-7, "human-validation"), make(-7, "coingecko", "PENDING_APPROVAL"), make(-24 * 5),
  ], now);
  assert.equal(result.length, 1);
});

test("the bot's window defaults to 2 hours and can be set per category", () => {
  const h = 3_600_000;
  assert.equal(evidenceWindowMs("Sports", {}), 2 * h);
  assert.equal(evidenceWindowMs("Sports", { MARKET_EVIDENCE_WINDOW_MINUTES: "180" }), 3 * h);
  assert.equal(evidenceWindowMs("Economics", { MARKET_EVIDENCE_WINDOW_MINUTES: "180", MARKET_EVIDENCE_ECONOMICS_WINDOW_MINUTES: "60" }), h);
  assert.equal(evidenceWindowMs("Economics", { MARKET_EVIDENCE_ECONOMICS_WINDOW_MINUTES: "nonsense" }), 2 * h);
});
