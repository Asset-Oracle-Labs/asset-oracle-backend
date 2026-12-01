import test from "node:test";
import assert from "node:assert/strict";
import { verifyPublicationEvidence, type PublicationEvidence } from "./publicationVerification.js";

const wallet = "0x1111111111111111111111111111111111111111";
const manager = "0x2222222222222222222222222222222222222222";

const validEvidence: PublicationEvidence = {
  expectedChainId: 42421,
  actualChainId: 42421,
  receiptStatus: "success",
  transactionTo: manager,
  transactionFrom: wallet,
  managerAddress: manager,
  authenticatedWallet: wallet,
  marketId: "12",
  eventMarketId: "12",
  expectedQuestion: "Will the test pass?",
  eventQuestion: "Will the test pass?",
  eventStablecoin: 0,
  eventCloseTime: 1_800_000_000n,
  expectedCloseTime: 1_800_000_000n,
  marketChallengePeriod: 10800,
  eventCreator: wallet,
};

test("accepts matching Enugu publication evidence", () => {
  assert.equal(verifyPublicationEvidence(validEvidence), null);
});

test("rejects wrong chain configuration or RPC chain", () => {
  assert.match(verifyPublicationEvidence({ ...validEvidence, actualChainId: 1 }) ?? "", /chain ID/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, expectedChainId: 1 }) ?? "", /chain ID/i);
});

test("rejects failed transaction receipts", () => {
  assert.match(verifyPublicationEvidence({ ...validEvidence, receiptStatus: "reverted" }) ?? "", /did not succeed/i);
});

test("rejects transaction sent to a different contract", () => {
  assert.match(verifyPublicationEvidence({ ...validEvidence, transactionTo: wallet }) ?? "", /target/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, transactionTo: null }) ?? "", /target/i);
});

test("rejects transaction sender that differs from authenticated wallet", () => {
  assert.match(verifyPublicationEvidence({ ...validEvidence, transactionFrom: manager }) ?? "", /sender/i);
});

test("rejects mismatched MarketCreated event fields", () => {
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventMarketId: "13" }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventQuestion: "Different question" }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventStablecoin: 1 }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventCloseTime: 1n }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventCreator: manager }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventCreator: null }) ?? "", /MarketCreated/i);
});

test("rejects missing market ID, question, stablecoin, close time, or creator evidence", () => {
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventMarketId: null }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventQuestion: null }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventStablecoin: null }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventCloseTime: null }) ?? "", /MarketCreated/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, eventCreator: null }) ?? "", /MarketCreated/i);
});

test("rejects a creator address that differs only by identity", () => {
  assert.match(
    verifyPublicationEvidence({ ...validEvidence, eventCreator: "0x3333333333333333333333333333333333333333" }) ?? "",
    /MarketCreated/i,
  );
});

test("rejects a market with a challenge period other than 3 hours (or the earlier 1-hour trial)", () => {
  assert.match(verifyPublicationEvidence({ ...validEvidence, marketChallengePeriod: 7200 }) ?? "", /challenge period.*10800 seconds/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, marketChallengePeriod: 90000 }) ?? "", /challenge period.*10800 seconds/i);
  assert.match(verifyPublicationEvidence({ ...validEvidence, marketChallengePeriod: 0 }) ?? "", /challenge period.*10800 seconds/i);
});

test("accepts the 1-hour trial period for markets published during it", () => {
  assert.equal(verifyPublicationEvidence({ ...validEvidence, marketChallengePeriod: 3600 }), null);
});

test("sports markets get a 4-hour window, everything else 3 hours", async () => {
  const { challengePeriodSecondsFor } = await import("./publicationVerification.js");
  assert.equal(challengePeriodSecondsFor("football-data"), 14400);
  assert.equal(challengePeriodSecondsFor(" API-NBA "), 14400);
  assert.equal(challengePeriodSecondsFor("coingecko"), 10800);
  assert.equal(challengePeriodSecondsFor("bls"), 10800);
  assert.equal(challengePeriodSecondsFor(undefined), 10800);
});

test("accepts a published sports market with the 4-hour period", () => {
  assert.equal(verifyPublicationEvidence({ ...validEvidence, marketChallengePeriod: 14400 }), null);
});

test("night rule: a voting deadline after 22:00 or before 11:00 Lagos time moves to 11:00", async () => {
  const { challengePeriodSecondsFor, isAcceptedChallengePeriod, isNightDeadline } = await import("./publicationVerification.js");
  // Lagos is UTC+1. Times below are UTC.
  const at = (iso: string) => Date.parse(iso) / 1000;
  // Daily crypto market: closes 19:00 Lagos, deadline 22:00 exactly: unchanged.
  assert.equal(challengePeriodSecondsFor("coingecko", at("2026-11-22T18:00:00Z")), 10800);
  assert.equal(isNightDeadline(at("2026-11-22T21:00:00Z")), false);
  // Football kicking off 21:00 Lagos closes 20:50: deadline 00:50 moves to 11:00 the next day.
  const football = challengePeriodSecondsFor("football-data", at("2026-11-22T19:50:00Z"));
  assert.equal(at("2026-11-22T19:50:00Z") + football, at("2026-11-23T10:00:00Z"));
  // NBA tipping off 01:30 Lagos closes 01:25: deadline 05:25 moves to 11:00 the same morning.
  const nba = challengePeriodSecondsFor("api-nba", at("2026-11-23T00:25:00Z"));
  assert.equal(at("2026-11-23T00:25:00Z") + nba, at("2026-11-23T10:00:00Z"));
  // Exchange rates close 00:30 Lagos: deadline 03:30 moves to 11:00.
  assert.equal(at("2026-11-22T23:30:00Z") + challengePeriodSecondsFor("exchangerate", at("2026-11-22T23:30:00Z")), at("2026-11-23T10:00:00Z"));
  // A deadline at 11:00 or later in the day is not touched.
  assert.equal(challengePeriodSecondsFor("coingecko", at("2026-11-23T07:00:00Z")), 10800);
  // Accepted on-chain: normal periods, or any period ending at 11:00 Lagos within 18 hours.
  assert.equal(isAcceptedChallengePeriod(football, at("2026-11-22T19:50:00Z")), true);
  assert.equal(isAcceptedChallengePeriod(nba, at("2026-11-23T00:25:00Z")), true);
  assert.equal(isAcceptedChallengePeriod(football + 60, at("2026-11-22T19:50:00Z")), false);
  // Longer than any night-rule period (37 hours), even though it ends at 11:00 Lagos.
  assert.equal(isAcceptedChallengePeriod(38 * 3600, at("2026-11-21T20:00:00Z")), false);
  // FRED markets: 24 hours.
  assert.equal(isAcceptedChallengePeriod(86400, null), true);
  assert.equal(isAcceptedChallengePeriod(14400, null), true);
});
