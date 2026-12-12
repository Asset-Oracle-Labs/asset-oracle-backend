import { strict as assert } from "node:assert";
import test from "node:test";
import { heldAllWeek, weekSampleBlocks } from "./holderBooster.js";

test("deep audit D15: SHALOM must be held now and 2, 4 and 7 days ago", () => {
  assert.equal(heldAllWeek([150_000, 120_000, 100_000, 110_000], 100_000), true);
  // Passed from another wallet two days ago: earlier balances were below the minimum.
  assert.equal(heldAllWeek([150_000, 0, 0, 0], 100_000), false);
  assert.equal(heldAllWeek([150_000, 150_000, 99_999, 150_000], 100_000), false);
  assert.equal(heldAllWeek([], 100_000), false);
});

test("sample blocks come from the average block time, never below block 1", () => {
  // 1,000 blocks in 5,000 seconds: 5 seconds a block, so a day is 17,280 blocks.
  const latest = { number: 1_000_000n, timestamp: 2_000_000_000n };
  const earlier = { number: 999_000n, timestamp: 1_999_995_000n };
  assert.deepEqual(weekSampleBlocks(latest, earlier), [1_000_000n - 34_560n, 1_000_000n - 69_120n, 1_000_000n - 120_960n]);
  assert.deepEqual(weekSampleBlocks({ number: 5_000n, timestamp: 2_000_000_000n }, { number: 4_000n, timestamp: 1_999_995_000n }), [1n, 1n, 1n]);
  assert.throws(() => weekSampleBlocks(latest, latest));
});
