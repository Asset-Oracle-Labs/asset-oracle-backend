import { strict as assert } from "node:assert";
import test from "node:test";
import { positionPayout, settlementFee, winnerPayout } from "./payoutMath.js";

const USDT = 1_000_000n;

test("fee on profit: a winner always gets the stake back plus 90% of the profit", () => {
  // 100 on the winning side, 2 on the losing side; you staked 2 of the 100.
  const payout = winnerPayout(2n * USDT, 100n * USDT, 102n * USDT, 1_000n, true);
  assert.equal(payout, 2n * USDT + (2n * USDT * 9n) / 10n / 50n); // 2 + 0.036
  assert.ok(payout > 2n * USDT);
  assert.equal(settlementFee(102n * USDT, 2n * USDT, 1_000n, true), 200_000n);
});

test("the old whole-pool fee could pay a winner less than the stake (live testnet V3)", () => {
  const payout = winnerPayout(2n * USDT, 100n * USDT, 102n * USDT, 1_000n, false);
  assert.ok(payout < 2n * USDT); // 1.836
});

test("an even market: the fee is 10% of the losing side, not of the whole pool", () => {
  // 3 YES (won) v 1 NO.
  assert.equal(winnerPayout(3n * USDT, 3n * USDT, 4n * USDT, 1_000n, true), 3_900_000n);
  assert.equal(winnerPayout(3n * USDT, 3n * USDT, 4n * USDT, 1_000n, false), 3_600_000n);
  assert.equal(winnerPayout(0n, 3n * USDT, 4n * USDT, 1_000n, true), 0n);
});

test("a position's payout is the same before and after it is claimed, and refunds pay the stake back", async () => {
  const share = (winningStake: bigint, winningPool: bigint) => winnerPayout(winningStake, winningPool, 102n * USDT, 1_000n, true);
  const base = { final: true, yes: 2n * USDT, no: 0n, totalYes: 100n * USDT, totalNo: 2n * USDT };
  // Closed without both sides, timed out or cancelled: outcome stays UNRESOLVED (0), everyone gets the stake back.
  assert.equal(await positionPayout({ ...base, status: 4, outcome: 0 }, share), 2n * USDT);
  assert.equal(await positionPayout({ ...base, status: 5, outcome: 0 }, share), 2n * USDT);
  assert.equal(await positionPayout({ ...base, status: 3, outcome: 3 }, share), 2n * USDT);
  // A YES result pays the winner's share; the NO side gets nothing.
  assert.equal(await positionPayout({ ...base, status: 3, outcome: 1 }, share), share(2n * USDT, 100n * USDT));
  assert.equal(await positionPayout({ ...base, status: 3, outcome: 2 }, share), 0n);
  // Nothing is owed before the market is final.
  assert.equal(await positionPayout({ ...base, final: false, status: 1, outcome: 0 }, share), 0n);
});
