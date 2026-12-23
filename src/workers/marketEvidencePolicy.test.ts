import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIDENCE_GRACE_MS, FRED_DAY_EVIDENCE_WINDOW_MS, evidenceWindowEndsAt, isFredDayRule, selectEvidenceEligibleProposals, selectEvidenceMissedProposals, evidenceWindowMs } from "./marketEvidencePolicy.js";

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

test("tomorrow's weather, air and app-flow markets wait for their result time; earlier readings are collected again", async () => {
  const { isPrematureEvidence, evidenceReadyAt } = await import("./marketEvidencePolicy.js");
  const air = { id: "a", status: "APPROVED", category: "Regional", resolvesAt: "2026-12-14T01:30:00.000Z", resolutionRule: { sourceId: "open-meteo", observationTime: "2026-12-12T23:30:00.000Z" } };
  const price = { id: "p", status: "APPROVED", category: "Digital Assets", resolvesAt: "2026-12-13T05:45:00.000Z", resolutionRule: { sourceId: "coingecko", observationTime: "2026-12-13T05:30:00.000Z" } };
  // An hour into the measured day: the air market is not ready; it is from its result time.
  assert.deepEqual(selectEvidenceEligibleProposals([air], Date.parse("2026-12-13T00:01:45.000Z")), []);
  assert.equal(selectEvidenceEligibleProposals([air], Date.parse("2026-12-14T01:31:00.000Z")).length, 1);
  assert.equal(evidenceReadyAt(air), Date.parse("2026-12-14T01:30:00.000Z"));
  assert.equal(isPrematureEvidence(air, "2026-12-13T00:01:45.579Z"), true);
  assert.equal(isPrematureEvidence(air, "2026-12-14T01:32:00.000Z"), false);
  // Price markets keep their observation time.
  assert.equal(evidenceReadyAt(price), Date.parse("2026-12-13T05:30:00.000Z"));
  assert.equal(isPrematureEvidence(price, "2026-12-13T05:31:00.000Z"), false);
  assert.equal(selectEvidenceEligibleProposals([{ ...air, resolutionRule: { ...air.resolutionRule, sourceId: "afriflux" } }], Date.parse("2026-12-13T12:00:00.000Z")).length, 0);
});

test("a FRED one-day market keeps being tried until FRED files the day, not only 2 hours", () => {
  // Market #1759 (23 Dec 2026): DGS10 for Tue 22 Dec, read from 23 Dec 12:00 UTC, result 13:30 UTC. FRED filed it at
  // about 21:15 UTC that day, long after the old 2-hour window (15:30 UTC) had closed.
  const proposal = {
    id: "dgs10",
    status: "APPROVED",
    category: "Economics",
    resolvesAt: "2026-12-23T13:30:00.000Z",
    resolutionRule: { sourceId: "fred", observationTime: "2026-12-23T12:00:00.000Z", query: { seriesId: "DGS10", start: "2026-12-22", end: "2026-12-22" } },
  };
  assert.equal(new Date(evidenceWindowEndsAt(proposal, {})).toISOString(), "2026-12-24T09:30:00.000Z");
  assert.equal(selectEvidenceEligibleProposals([proposal], Date.parse("2026-12-23T21:20:00Z")).length, 1);
  assert.equal(selectEvidenceMissedProposals([proposal], Date.parse("2026-12-23T21:20:00Z")).length, 0);
  assert.equal(selectEvidenceMissedProposals([proposal], Date.parse("2026-12-24T09:31:00Z")).length, 1);
  assert.equal(FRED_DAY_EVIDENCE_WINDOW_MS, 20 * 3_600_000);
});

test("other FRED markets and other sources keep the normal window", () => {
  const latest = { status: "APPROVED", category: "Economics", resolvesAt: "2026-12-23T13:30:00.000Z", resolutionRule: { sourceId: "fred", observationTime: "2026-12-23T12:00:00.000Z", query: { seriesId: "DGS10" } } };
  assert.equal(new Date(evidenceWindowEndsAt(latest, {})).toISOString(), "2026-12-23T15:30:00.000Z");
  const other = { ...latest, resolutionRule: { ...latest.resolutionRule, sourceId: "coingecko", query: { start: "2026-12-22", end: "2026-12-22" } } };
  assert.equal(new Date(evidenceWindowEndsAt(other, {})).toISOString(), "2026-12-23T15:30:00.000Z");
  assert.equal(isFredDayRule({ sourceId: "FRED", query: { start: "2026-12-22", end: "2026-12-22" } }), true);
  assert.equal(isFredDayRule({ sourceId: "fred", query: { start: "2026-12-22" } }), false);
  // An owner setting longer than 20 hours still wins.
  assert.equal(new Date(evidenceWindowEndsAt({ ...latest, resolutionRule: { ...latest.resolutionRule, query: { start: "2026-12-22", end: "2026-12-22" } } }, { MARKET_EVIDENCE_ECONOMICS_WINDOW_MINUTES: "1800" })).toISOString(), "2026-12-24T19:30:00.000Z");
});
