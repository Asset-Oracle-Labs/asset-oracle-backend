import { strict as assert } from "node:assert";
import test from "node:test";
import { bitgetCloseAt, bitgetUrl, configuredQuickAssets, okxCloseAt, okxUrl, priceSources, QUICK_ASSETS, sourceName, SOURCE_MEDIAN, usesOtherExchanges } from "./quickRoundsPrice.js";

// Owner, 24 Dec 2026: Pi Network Quick Rounds on testnet. Pi isn't on Coinbase or Binance.
const T = 1_800_000_000;

test("Pi is priced from Kraken, OKX and Bitget, never Coinbase or Binance", () => {
  assert.equal(QUICK_ASSETS.PI.envAddress, "QUICK_ROUNDS_PI_ADDRESS");
  assert.equal(usesOtherExchanges("PI"), true);
  assert.equal(usesOtherExchanges("BTC"), false);
  assert.deepEqual(priceSources(T, "PI", false).map(([name]) => name), ["Kraken", "OKX", "Bitget"]);
  assert.deepEqual(priceSources(T, "BTC", false).map(([name]) => name), ["Coinbase", "Binance"]);
  assert.deepEqual(priceSources(T, "BTC", true).map(([name]) => name), ["Coinbase", "Binance", "Kraken"]);
  assert.match(okxUrl(T, "PI"), /instId=PI-USDT&bar=1m&after=1800000000000/);
  assert.match(bitgetUrl(T, "PI"), /symbol=PIUSDT&granularity=1min&endTime=1800000000000/);
  assert.equal(sourceName(SOURCE_MEDIAN, "PI"), "middle of Kraken, OKX and Bitget");
  assert.equal(sourceName(SOURCE_MEDIAN), "middle of Coinbase, Binance and Kraken");
});

test("OKX and Bitget candles are read at the close of the minute before the boundary", () => {
  const openMs = String((T - 60) * 1000);
  assert.equal(okxCloseAt({ code: "0", data: [[String(T * 1000 - 0), "1", "1", "1", "0.30", "1"], [openMs, "0.2", "0.3", "0.2", "0.2345", "9"]] }, T), 23_450_000n);
  assert.equal(bitgetCloseAt({ code: "00000", data: [[openMs, "0.2", "0.3", "0.2", "0.2351", "9"]] }, T), 23_510_000n);
  assert.throws(() => okxCloseAt({ code: "51001", data: [] }, T), /unexpected/);
  assert.throws(() => bitgetCloseAt({ code: "00000", data: [] }, T), /no 1-minute candle/);
});

test("Pi is switched on only once its contract address is set", () => {
  const address = "0x" + "1".repeat(40);
  assert.deepEqual(configuredQuickAssets({ QUICK_ROUNDS_PI_ADDRESS: address } as NodeJS.ProcessEnv).map((item) => item.asset), ["PI"]);
});
