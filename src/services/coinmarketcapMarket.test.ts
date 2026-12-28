import { test } from "node:test";
import assert from "node:assert/strict";
import { checkReadingTime, fetchCmcMarketSpots, isCmcMarketMetric, parseAltcoinSeason, parseFearGreed, parseGlobalMetric, parseRank, parseSevenDayLead } from "./coinmarketcapMarket.js";
import { findCmcCategory, parseCmcCategories } from "./coinmarketcapRwa.js";

test("Fear and Greed, Altcoin Season and the global figures are read from their replies", () => {
  assert.equal(parseFearGreed({ data: { value: 47, value_classification: "Neutral", update_time: "2026-12-28T14:00:00Z" } }).value, 47);
  assert.throws(() => parseFearGreed({ data: { value: 140, update_time: "2026-12-28T14:00:00Z" } }), /no Fear and Greed/);
  assert.equal(parseAltcoinSeason({ data: { altcoin_index: 31, snapshot_time: "2026-12-28T14:00:00Z" } }).value, 31);
  assert.equal(parseAltcoinSeason({ data: [{ altcoin_index: 33, snapshot_time: 1798466400 }] }).value, 33);
  const global = { data: { btc_dominance: 58.4321, last_updated: "2026-12-28T14:00:00Z", quote: { USD: { total_market_cap: 3.21e12, stablecoin_market_cap: 3.1e11, last_updated: "2026-12-28T14:00:00Z" } } } };
  assert.equal(parseGlobalMetric(global, "btc_dominance").value, 58.4321);
  assert.equal(parseGlobalMetric(global, "total_market_cap").value, 3.21e12);
  assert.equal(parseGlobalMetric(global, "stablecoin_market_cap").value, 3.1e11);
});

test("coin against coin uses the 7-day change, and rank is the coin's place", () => {
  const quotes = { data: {
    5426: { id: 5426, slug: "solana", cmc_rank: 6, quote: { USD: { percent_change_7d: -2.5, last_updated: "2026-12-28T14:00:00Z" } } },
    1027: { id: 1027, slug: "ethereum", cmc_rank: 2, quote: { USD: { percent_change_7d: -4, last_updated: "2026-12-28T14:01:00Z" } } },
    1839: { id: 1839, slug: "bnb", cmc_rank: 4, quote: { USD: { percent_change_7d: 1, last_updated: "2026-12-28T14:00:00Z" } } },
  } };
  assert.equal(parseSevenDayLead(quotes, "solana", "ethereum").value, 1.5);
  assert.equal(parseRank(quotes, "bnb").value, 4);
  assert.throws(() => parseRank(quotes, "cardano"), /no rank/);
});

test("a figure settles a market only when it is timed close to the observation time", () => {
  const at = Date.parse("2026-12-28T14:00:00Z");
  assert.doesNotThrow(() => checkReadingTime("2026-12-28T13:50:00Z", "btc_dominance", at, at + 5 * 60_000));
  assert.throws(() => checkReadingTime("2026-12-28T13:40:00Z", "btc_dominance", at, at + 5 * 60_000), /too old/);
  assert.doesNotThrow(() => checkReadingTime("2026-12-28T13:40:00Z", "fear_greed", at, at + 5 * 60_000));
  assert.throws(() => checkReadingTime("2026-12-28T14:00:00Z", "fear_greed", at, at - 1), /Too early/);
  assert.throws(() => checkReadingTime("2026-12-28T14:00:00Z", "fear_greed", at, at + 46 * 60_000), /Too late/);
  assert.equal(isCmcMarketMetric("cmc_rank"), true);
  assert.equal(isCmcMarketMetric("price"), false);
});

test("a fixed-line metric never asks for a line", async () => {
  assert.equal((await fetchCmcMarketSpots(["cmc_rank", "percent_change_7d_lead"])).size, 0);
});

test("a category is found by its exact name only", () => {
  const categories = parseCmcCategories({ data: [
    { id: "a", name: "Tokenized Treasury Bonds (T-Bonds)", market_cap: 4.05e9, last_updated: "2026-12-28T14:00:00Z" },
    { id: "b", name: "Tokenized Treasury Bills (T-Bills)", market_cap: 0, last_updated: "2026-12-28T14:00:00Z" },
  ] });
  assert.equal(findCmcCategory(categories, "tokenized treasury bonds (t-bonds)").market_cap, 4.05e9);
  assert.equal(findCmcCategory(categories, "Tokenized Treasury Bills (T-Bills)").market_cap, null);
  assert.throws(() => findCmcCategory(categories, "Tokenized Treasury"), /no category/);
});
