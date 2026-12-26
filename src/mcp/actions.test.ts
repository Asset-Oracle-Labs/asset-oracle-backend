import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, parseAbi } from "viem";
import {
  QUICK_ROUNDS_ABI, bettingRound, claimLink, marketPageLink, parseTokenAmount, payoutTransactions, quickBetTransactions,
  quickClaimTransactions, quickRoundsLink, stakeLink, stakeTotalWithFee, stakeTransactions, feePercent, testFundsLink,
} from "./actions.js";
import { ToolError } from "./protocol.js";

const SITE = "https://testnet.assetoracleapp.xyz";
const TOKEN = "0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF";
const MANAGER = "0x1111111111111111111111111111111111111111";
const QUICK = "0x2222222222222222222222222222222222222222";

test("the betting round is the next five-minute boundary", () => {
  assert.equal(bettingRound(Date.UTC(2026, 11, 11, 12, 0, 0)), Date.UTC(2026, 11, 11, 12, 5, 0) / 1000);
  assert.equal(bettingRound(Date.UTC(2026, 11, 11, 12, 4, 59)), Date.UTC(2026, 11, 11, 12, 5, 0) / 1000);
});

test("amounts are plain decimals inside the allowed range", () => {
  assert.equal(parseTokenAmount("10", 6, 1, 100, "USDC"), 10_000_000n);
  assert.equal(parseTokenAmount(" 2.5 ", 6, 1, 100, "USDC"), 2_500_000n);
  for (const bad of ["", "-1", "1e3", "0x10", "1,000", "abc", "1.1234567"]) {
    assert.throws(() => parseTokenAmount(bad, 6, 1, 100, "USDC"), ToolError, bad);
  }
  assert.throws(() => parseTokenAmount("0.5", 6, 1, 100, "USDC"), /between 1 and 100/);
  assert.throws(() => parseTokenAmount("101", 6, 1, 100, "USDC"), /between 1 and 100/);
});

test("sign links open the normal site pages, marked as prepared by an assistant", () => {
  assert.equal(stakeLink(SITE, "42", "YES", "10"), `${SITE}/markets/42?side=yes&amount=10&via=agent`);
  assert.equal(claimLink(SITE, "42"), `${SITE}/claims?market=42&via=agent`);
  assert.equal(quickRoundsLink(SITE, "BTC", "UP", "5"), `${SITE}/markets/quick-rounds?asset=btc&dir=up&amount=5&via=agent`);
  assert.equal(quickRoundsLink(SITE, "ETH", undefined, undefined, "mine"), `${SITE}/markets/quick-rounds?asset=eth&tab=mine&via=agent`);
  assert.equal(testFundsLink(SITE), `${SITE}/portfolio?via=agent`);
  assert.equal(marketPageLink(SITE, "7"), `${SITE}/markets/7`);
  // Links never leave the configured site, whatever is passed in.
  assert.equal(new URL(stakeLink(SITE, "//evil.example", "NO", "1")).host, "testnet.assetoracleapp.xyz");
});

test("the 1% trading fee is added on top and rounded up, as the contract charges it", () => {
  assert.equal(stakeTotalWithFee(10_000_000n), 10_100_000n);
  assert.equal(stakeTotalWithFee(2_000_001n), 2_020_002n);
});

test("Markets V7's 2% trading fee: the approval covers stake plus 2%, rounded up", () => {
  assert.equal(stakeTotalWithFee(10_000_000n, 200n), 10_200_000n);
  assert.equal(stakeTotalWithFee(2_000_001n, 200n), 2_040_002n);
  assert.equal(stakeTotalWithFee(2n * 10n ** 18n, 200n), 2_040_000_000_000_000_000n);
  assert.equal(feePercent(100n), "1%");
  assert.equal(feePercent(200n), "2%");
  assert.equal(feePercent(150n), "1.5%");
  const [approve] = stakeTransactions({ chainId: 42420, token: TOKEN, manager: MANAGER, marketId: "42", side: "YES", units: 10_000_000n, feeBps: 200n });
  const approval = decodeFunctionData({ abi: parseAbi(["function approve(address,uint256)"]), data: approve.data });
  assert.deepEqual(approval.args, [MANAGER, 10_200_000n]);
  assert.match(approve.description, /2% fee/);
});

test("raw stake transactions approve the stake plus fee, then stake the exact amount", () => {
  const [approve, stake] = stakeTransactions({ chainId: 42421, token: TOKEN, manager: MANAGER, marketId: "42", side: "NO", units: 10_000_000n });
  assert.equal(approve.to, TOKEN);
  const approval = decodeFunctionData({ abi: parseAbi(["function approve(address,uint256)"]), data: approve.data });
  assert.deepEqual(approval.args, [MANAGER, 10_100_000n]);
  assert.equal(stake.to, MANAGER);
  const call = decodeFunctionData({ abi: parseAbi(["function stake(uint256,bool,uint256)"]), data: stake.data });
  assert.deepEqual(call.args, [42n, false, 10_000_000n]);
});

test("payouts finalize first when the challenge period is over, and refund cancelled markets", () => {
  const abi = parseAbi(["function finalizeMarket(uint256)", "function claim(uint256)", "function refundCancelled(uint256)"]);
  const steps = payoutTransactions({ chainId: 42421, manager: MANAGER, marketId: "9", finalizeFirst: true, refund: false });
  assert.deepEqual(steps.map((step) => decodeFunctionData({ abi, data: step.data }).functionName), ["finalizeMarket", "claim"]);
  const refund = payoutTransactions({ chainId: 42421, manager: MANAGER, marketId: "9", finalizeFirst: false, refund: true });
  assert.deepEqual(refund.map((step) => decodeFunctionData({ abi, data: step.data }).functionName), ["refundCancelled"]);
});

test("Quick Rounds transactions bet on the named round and claim a list of rounds", () => {
  const [, bet] = quickBetTransactions({ chainId: 42421, token: TOKEN, contract: QUICK, round: 1_800_000_000, direction: "UP", units: 5_000_000n });
  assert.deepEqual(decodeFunctionData({ abi: QUICK_ROUNDS_ABI, data: bet.data }).args, [1_800_000_000n, true, 5_000_000n]);
  const [claim] = quickClaimTransactions({ chainId: 42421, contract: QUICK, rounds: [1_800_000_000, 1_800_000_300] });
  assert.deepEqual(decodeFunctionData({ abi: QUICK_ROUNDS_ABI, data: claim.data }).args, [[1_800_000_000n, 1_800_000_300n]]);
});
