import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { parsePolymarketUrl, yesPriceOf } = await import("./referenceOdds.js");

test("only polymarket.com event links are accepted", () => {
  assert.deepEqual(parsePolymarketUrl("https://polymarket.com/event/bitcoin-above-100k-on-dec-31/bitcoin-above-100k"), { eventSlug: "bitcoin-above-100k-on-dec-31", marketSlug: "bitcoin-above-100k" });
  assert.deepEqual(parsePolymarketUrl("https://polymarket.com/event/fed-cut-in-january?tid=1"), { eventSlug: "fed-cut-in-january", marketSlug: null });
  assert.equal(parsePolymarketUrl("http://polymarket.com/event/x"), null);
  assert.equal(parsePolymarketUrl("https://polymarket.com.evil.io/event/x"), null);
  assert.equal(parsePolymarketUrl("https://polymarket.com/markets"), null);
  assert.equal(parsePolymarketUrl("not a link"), null);
});

test("the YES price comes from a two-outcome Yes/No market only", () => {
  assert.equal(yesPriceOf({ outcomes: "[\"Yes\", \"No\"]", outcomePrices: "[\"0.58\", \"0.42\"]" }), 0.58);
  assert.equal(yesPriceOf({ outcomes: "[\"No\", \"Yes\"]", outcomePrices: "[\"0.3\", \"0.7\"]" }), 0.7);
  assert.equal(yesPriceOf({ outcomes: "[\"Trump\", \"Harris\"]", outcomePrices: "[\"0.5\", \"0.5\"]" }), null);
  assert.equal(yesPriceOf({ outcomes: "bad", outcomePrices: "[]" }), null);
});
