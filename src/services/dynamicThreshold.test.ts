import { strict as assert } from "node:assert";
import test from "node:test";
import { applyTargetToText, computeDynamicTarget, formatTargetValue } from "./dynamicThreshold.js";

test("rounds a target above the current price to the nearest step", () => {
  assert.equal(computeDynamicTarget(118432, 3, 1000), 122000);
  assert.equal(computeDynamicTarget(4180.5, 3, 50), 4300);
});

test("supports targets below the current price", () => {
  assert.equal(computeDynamicTarget(118432, -3, 1000), 115000);
});

test("handles fractional rounding steps without floating point noise", () => {
  assert.equal(computeDynamicTarget(2.87, 3, 0.05), 2.95);
  assert.equal(computeDynamicTarget(2.87, 3, 0.1), 3);
});

test("keeps six significant digits when no rounding step is given, so small offsets stay exact", () => {
  assert.equal(computeDynamicTarget(2.87, 3), 2.9561);
  // +0.1% on a large market cap lands within 0.001% of the exact value.
  const target = computeDynamicTarget(185_432_100_000, 0.1);
  assert.ok(Math.abs(target / (185_432_100_000 * 1.001) - 1) < 0.00001);
});

test("rejects invalid inputs", () => {
  assert.throws(() => computeDynamicTarget(0, 3, 1000), /positive spot price/i);
  assert.throws(() => computeDynamicTarget(Number.NaN, 3, 1000), /positive spot price/i);
  assert.throws(() => computeDynamicTarget(100, -100, 1), /offset/i);
  assert.throws(() => computeDynamicTarget(100, 3, 0), /rounding step/i);
});

test("formats targets for question text", () => {
  assert.equal(formatTargetValue(122000), "122,000");
  assert.equal(formatTargetValue(3), "3");
  assert.equal(formatTargetValue(0.0123), "0.0123");
});

test("replaces every placeholder in a text", () => {
  assert.equal(
    applyTargetToText("Above {{targetValue}} USD? Target is {{targetValue}}.", 122000),
    "Above 122,000 USD? Target is 122,000.",
  );
});

test("tiny token prices are never 0: 3+ zeros after the point in short notation", async () => {
  const { formatTargetValue } = await import("./dynamicThreshold.js");
  assert.equal(formatTargetValue(0.00000000119175), "0.₈119175");
  assert.equal(formatTargetValue(0.0000000016065), "0.₈16065");
  assert.equal(formatTargetValue(0.0002), "0.₃2");
  assert.equal(formatTargetValue(0.002), "0.002");
  assert.equal(formatTargetValue(0.8), "0.8");
  assert.equal(formatTargetValue(1.2895), "1.2895");
  assert.equal(formatTargetValue(43000), "43,000");
});
