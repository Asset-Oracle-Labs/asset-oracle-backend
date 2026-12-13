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

test("every new market waits 1 hour after the validators' result, day or night (owner, 13 Dec 2026)", async () => {
  const { challengePeriodSecondsFor, SETTLE_WAIT_SECONDS } = await import("./publicationVerification.js");
  assert.equal(SETTLE_WAIT_SECONDS, 3600);
  for (const source of ["football-data", " API-NBA ", "coingecko", "bls", "fred", "open-meteo", "api-american-football", "livetennisapi", undefined]) {
    assert.equal(challengePeriodSecondsFor(source), 3600);
    assert.equal(challengePeriodSecondsFor(source, Date.parse("2026-11-22T23:30:00Z") / 1000), 3600);
  }
});

test("accepts a published sports market with the 4-hour period", () => {
  assert.equal(verifyPublicationEvidence({ ...validEvidence, marketChallengePeriod: 14400 }), null);
});

test("markets made before the change keep their accepted periods; the night check still reads the clock", async () => {
  const { isAcceptedChallengePeriod, isNightDeadline } = await import("./publicationVerification.js");
  const at = (iso: string) => Date.parse(iso) / 1000;
  assert.equal(isNightDeadline(at("2026-11-22T21:00:00Z")), false);
  assert.equal(isNightDeadline(at("2026-11-23T00:50:00Z")), true);
  assert.equal(isAcceptedChallengePeriod(3600, null), true);
  assert.equal(isAcceptedChallengePeriod(14400, null), true);
  assert.equal(isAcceptedChallengePeriod(at("2026-11-23T10:00:00Z") - at("2026-11-22T19:50:00Z"), at("2026-11-22T19:50:00Z")), true);
});
