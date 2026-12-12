import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:5432/test";
const { describeQuickBet, explainMarketState, precheckView } = await import("./supportDesk.js");
const { cleanText, supportAccess } = await import("../routes/supportAdmin.js");

const now = Date.UTC(2026, 11, 12, 12, 0, 0);
const base = { status: 0, outcome: 0, closeTime: BigInt(now / 1000 + 3600), resolvedAt: 0n, challengePeriod: 0n, totalYes: 10n, totalNo: 5n };

test("an open market before its close time is taking predictions", () => {
  const result = explainMarketState(base, now);
  assert.equal(result.state, "OPEN");
  assert.match(result.summary, /taking predictions/);
});

test("an open market past its close time is waiting for the bot to close it", () => {
  const result = explainMarketState({ ...base, closeTime: BigInt(now / 1000 - 60) }, now);
  assert.equal(result.state, "OPEN");
  assert.match(result.summary, /hasn't been closed yet/);
});

test("a closed market waits on validators, or on a refund when one side is empty", () => {
  assert.equal(explainMarketState({ ...base, status: 1 }, now).state, "WAITING_ON_VALIDATORS");
  assert.match(explainMarketState({ ...base, status: 1 }, now).summary, /validators/);
  assert.match(explainMarketState({ ...base, status: 1, totalNo: 0n }, now).summary, /only one side/i);
});

test("settled, refunded and cancelled markets say why and what the user can do", () => {
  assert.match(explainMarketState({ ...base, status: 3, outcome: 1 }, now).summary, /YES/);
  assert.match(explainMarketState({ ...base, status: 3, outcome: 1 }, now).userCan, /predicted YES can claim/);
  assert.match(explainMarketState({ ...base, status: 4, totalYes: 0n }, now).summary, /only one side/);
  assert.match(explainMarketState({ ...base, status: 4, outcome: 3 }, now).summary, /invalid/);
  assert.match(explainMarketState({ ...base, status: 4 }, now).summary, /no final result/);
  assert.equal(explainMarketState({ ...base, status: 5 }, now).state, "CANCELLED");
  assert.equal(explainMarketState({ ...base, status: 2 }, now).state, "DISPUTED");
  assert.match(explainMarketState({ ...base, status: 9 }, now).userCan, /Escalate/);
});

const bet = { contract: "0x5e54d2a7954f6c9bca4cf6a22aeab765a75b25ef", asset: "BTC", round: "1800000000", up: true, amount: "5000000", decimals: 6 };

test("a Quick Rounds bet that won and wasn't taken shows the amount to claim", () => {
  const view = describeQuickBet(bet, { state: 4, claimed: false, payout: 9_000_000n, refund: false });
  assert.equal(view.state, "UP_WON");
  assert.equal(view.amount, "5");
  assert.equal(view.claimable, "9");
  assert.match(view.note, /can be claimed/);
});

test("a Quick Rounds bet that lost, was refunded, was taken or couldn't be read says so", () => {
  assert.match(describeQuickBet(bet, { state: 5, claimed: false, payout: 0n, refund: false }).note, /lost/);
  assert.match(describeQuickBet(bet, { state: 6, claimed: false, payout: 5_000_000n, refund: true }).note, /Refunded round/);
  assert.match(describeQuickBet(bet, { state: 4, claimed: true, payout: 0n, refund: false }).note, /already taken/);
  assert.match(describeQuickBet(bet, { state: 2, claimed: false, payout: 0n, refund: false }).note, /hasn't finished/);
  assert.equal(describeQuickBet(bet, null).state, "UNKNOWN");
});

test("only the Support admin and the owner pass the gate, and only the owner is the owner", () => {
  const owner = "0x0000000000000000000000000000000000000001";
  const support = "0x0000000000000000000000000000000000000002";
  const user = "0x0000000000000000000000000000000000000003";
  const checks = { isOwner: (address: string) => address === owner, isSupport: (address: string) => address === support };
  assert.deepEqual(supportAccess(owner, checks), { allowed: true, owner: true });
  assert.deepEqual(supportAccess(support, checks), { allowed: true, owner: false });
  assert.deepEqual(supportAccess(user, checks), { allowed: false, owner: false });
  assert.deepEqual(supportAccess("not-a-wallet", checks), { allowed: false, owner: false });
});

test("notes lose markup, and a pre-check sees no payment details", () => {
  assert.equal(cleanText("  <b>bad</b>   source\n"), "bbad/b source");
  const view = precheckView({
    id: "a", question: "Q?", description: "D", category: "Economics", closesAt: "2026-12-20T00:00:00Z", resolvesAt: "2026-12-21T00:00:00Z",
    resolutionRule: { kind: "x" }, status: "PENDING_APPROVAL", submittedAt: "2026-12-12T00:00:00Z", walletAddress: "0xabc",
    ...({ paymentTxHash: "0xdead", escrowId: "1" } as Record<string, unknown>),
  });
  assert.equal("paymentTxHash" in view, false);
  assert.equal("escrowId" in view, false);
  assert.equal(view.proposer, "0xabc");
});
