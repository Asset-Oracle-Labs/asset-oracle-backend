import test from "node:test";
import assert from "node:assert/strict";
import { checkReadDelay, parseRwaPipeFund } from "./rwaPipe.js";

test("a fund's value, 24-hour change and yield across its chains", () => {
  const reading = parseRwaPipeFund({ success: true, data: [
    { symbol: "USYC", chain: "bsc", address: "0x1", tvl: 1000, change24h: 10, apy: 3.39 },
    { symbol: "USYC", chain: "ethereum", address: "0x2", tvl: 100, change24h: 0, apy: 3.39 },
    { symbol: "rUSYC", chain: "ethereum", address: "0x3", tvl: 999, change24h: 50, apy: 9 },
  ] }, "USYC");
  assert.equal(reading.chains.length, 2, "only exact symbol matches count");
  assert.equal(reading.total_tvl, 1100);
  // before = 1000/1.1 + 100 = 1009.09; change = (1100 - 1009.09)/1009.09 = 9.009%
  assert.ok(Math.abs(reading.tvl_change_24h! - 9.009) < 0.001);
  assert.equal(reading.apy, 3.39);
  assert.equal(parseRwaPipeFund({ data: [{ symbol: "BUIDL", tvl: 5, change24h: null, apy: null }] }, "BUIDL").apy, null);
});

test("a reading too long after the observation time is refused", () => {
  assert.doesNotThrow(() => checkReadDelay(0, 20 * 60_000));
  assert.throws(() => checkReadDelay(0, 60 * 60_000), /Too late/);
});
