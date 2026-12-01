import { strict as assert } from "node:assert";
import test from "node:test";
import { settlementFee, winnerPayout } from "./payoutMath.js";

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
