import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isPointUsdPrice, pricesAgree } from "./priceSecondSource.js";

test("only point USD prices get the second-source check", () => {
  assert.equal(isPointUsdPrice("market_data.current_price.usd", undefined), true);
  assert.equal(isPointUsdPrice("BTC/USD", "usd"), true);
  assert.equal(isPointUsdPrice("market_data.current_price.ngn", "ngn"), false);
  assert.equal(isPointUsdPrice("market_data.average_price_24h.usd", "usd"), false);
});

test("two price sources must be close and give the same answer (deep audit D4)", () => {
  const rule = { comparison: "ABOVE" as const, targetValue: 100_000 };
  assert.equal(pricesAgree(101_000, 100_900, rule).agree, true);
  assert.match(pricesAgree(101_000, 98_000, rule).reason ?? "", /differ by 2\.97%/);
  // Within 1% of each other but on different sides of the target: not settled on either.
  assert.match(pricesAgree(100_050, 99_950, rule).reason ?? "", /different sides of the target/);
  assert.equal(pricesAgree(100_050, Number.NaN, rule).agree, false);
  assert.equal(pricesAgree(99_000, 99_100, { comparison: "BELOW", targetValue: 100_000 }).agree, true);
});
