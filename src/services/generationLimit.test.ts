import { strict as assert } from "node:assert";
import test from "node:test";
import { dailyGenerationLimit, perCategoryDailyLimit } from "./generationLimit.js";

test("the daily limit is off unless a positive number is set", () => {
  assert.equal(dailyGenerationLimit({}), null);
  assert.equal(dailyGenerationLimit({ MARKET_GENERATION_DAILY_LIMIT: "" }), null);
  assert.equal(dailyGenerationLimit({ MARKET_GENERATION_DAILY_LIMIT: "0" }), null);
  assert.equal(dailyGenerationLimit({ MARKET_GENERATION_DAILY_LIMIT: "abc" }), null);
  assert.equal(dailyGenerationLimit({ MARKET_GENERATION_DAILY_LIMIT: "20" }), 20);
  assert.equal(dailyGenerationLimit({ MARKET_GENERATION_DAILY_LIMIT: "20.7" }), 20);
});

test("the limit is shared evenly between the five categories", () => {
  assert.equal(perCategoryDailyLimit(20), 4);
  assert.equal(perCategoryDailyLimit(21), 5);
  assert.equal(perCategoryDailyLimit(3), 1);
});
