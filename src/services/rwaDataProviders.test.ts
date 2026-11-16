import assert from "node:assert/strict";
import test from "node:test";
import {
  coinKey,
  parseHistoricalCoinPrice,
  pickBestDexScreenerPair,
  summarizeProtocols,
} from "./rwaDataProviders.js";

const PAXG = "0x45804880De22913dAFE09f4980848ECE6EcbAf78";

test("coinKey builds a lower-case chain prefix and rejects bad input", () => {
  assert.equal(coinKey("Ethereum", PAXG), `ethereum:${PAXG}`);
  assert.throws(() => coinKey("ethereum", "not-an-address"));
  assert.throws(() => coinKey("eth/../x", PAXG));
});

test("parseHistoricalCoinPrice reads a price close to the observation time", () => {
  const observed = Date.UTC(2026, 10, 1, 12, 0, 0);
  const key = coinKey("ethereum", PAXG);
  const response = { coins: { [key]: { price: 4050.5, symbol: "PAXG", timestamp: observed / 1000 + 60, confidence: 0.99 } } };
  const parsed = parseHistoricalCoinPrice(response, key, observed);
  assert.equal(parsed.price, 4050.5);
  assert.equal(parsed.symbol, "PAXG");
});

test("parseHistoricalCoinPrice rejects missing, non-positive and stale prices", () => {
  const observed = Date.UTC(2026, 10, 1, 12, 0, 0);
  const key = coinKey("ethereum", PAXG);
  assert.throws(() => parseHistoricalCoinPrice({ coins: {} }, key, observed));
  assert.throws(() => parseHistoricalCoinPrice({ coins: { [key]: { price: 0, timestamp: observed / 1000 } } }, key, observed));
  assert.throws(() => parseHistoricalCoinPrice({ coins: { [key]: { price: 5, timestamp: observed / 1000 - 3 * 3600 } } }, key, observed));
});

test("summarizeProtocols totals only RWA protocols and reports one protocol's growth", () => {
  const list = [
    { slug: "ondo-finance", name: "Ondo Finance", category: "RWA", tvl: 1000, change_1d: 1.5, change_7d: 4.2 },
    { slug: "other-rwa", category: "RWA", tvl: 500 },
    { slug: "aave", category: "Lending", tvl: 99999 },
  ];
  const all = summarizeProtocols(list);
  assert.equal(all.rwa_total_tvl, 1500);
  assert.equal(all.rwa_protocol_count, 2);
  const one = summarizeProtocols(list, "ondo-finance");
  assert.equal(one.tvl, 1000);
  assert.equal(one.change_7d, 4.2);
  assert.throws(() => summarizeProtocols(list, "missing"));
  assert.throws(() => summarizeProtocols([{ category: "Lending", tvl: 1 }]));
  assert.throws(() => summarizeProtocols({}));
});

test("pickBestDexScreenerPair chooses the deepest eligible pool and enforces the liquidity floor", () => {
  const token = "0x4563554284aA7148D6E6D0351519E954Ba3B6E02";
  const pairs = [
    { baseToken: { address: token, symbol: "XRWA" }, priceUsd: "0.10", liquidity: { usd: 60_000 }, volume: { h24: 1000 }, txns: { h24: { buys: 3, sells: 2 } } },
    { baseToken: { address: token.toLowerCase(), symbol: "XRWA" }, priceUsd: "0.11", liquidity: { usd: 120_000 }, volume: { h24: 5000 }, txns: { h24: { buys: 10, sells: 5 } }, priceChange: { h24: 2.5 } },
    { baseToken: { address: "0x0000000000000000000000000000000000000001" }, priceUsd: "9", liquidity: { usd: 9_000_000 } },
  ];
  const best = pickBestDexScreenerPair(pairs, token);
  assert.equal(best.priceUsd, 0.11);
  assert.equal(best.txns.h24, 15);
  assert.equal(best.priceChange.h24, 2.5);
  assert.equal(best.eligiblePoolCount, 2);
  assert.throws(() => pickBestDexScreenerPair(pairs, token, 1_000_000), /liquidity/);
  assert.throws(() => pickBestDexScreenerPair("nope", token));
});
