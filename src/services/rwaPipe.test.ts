import test from "node:test";
import assert from "node:assert/strict";
import { checkReadDelay, parseRwaPipeFund, pickStoredBracket, storedFeedFor, type StoredFeedPoint } from "./rwaPipe.js";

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

function point(value: number, observedAt: string): StoredFeedPoint {
  return { value, observed_at: observedAt, retrieved_at: observedAt, source_url: "https://rwapipe.com/api/tokens?search=BUIDL&limit=100", content_hash: "h" };
}

test("stored readings on both sides of a missed observation time settle it when they agree", () => {
  // The 20 Dec 2026 case: the bot slept from 23:53 to 07:21 UTC around a 06:00:12 UTC observation.
  const observation = Date.parse("2026-12-20T06:00:12.655Z");
  const points = [
    point(898115772.467549, "2026-12-19T12:20:20.229Z"),
    point(898115772.467549, "2026-12-19T18:21:07.979Z"),
    point(898115772.467549, "2026-12-20T07:20:28.747Z"),
    point(898200000, "2026-12-20T13:22:50.450Z"),
  ];
  const bracket = pickStoredBracket(points, observation);
  assert.ok(bracket);
  assert.equal(bracket.before.observed_at, "2026-12-19T18:21:07.979Z", "the newest reading at or before the time");
  assert.equal(bracket.after.observed_at, "2026-12-20T07:20:28.747Z", "the oldest reading after the time");
  assert.equal(bracket.before.value, 898115772.467549);
});

test("stored readings that differ, miss a side or are too far away settle nothing", () => {
  const observation = Date.parse("2026-12-20T06:00:00.000Z");
  assert.equal(pickStoredBracket([point(1, "2026-12-20T00:00:00.000Z"), point(2, "2026-12-20T07:00:00.000Z")], observation), null);
  assert.equal(pickStoredBracket([point(1, "2026-12-20T00:00:00.000Z")], observation), null);
  assert.equal(pickStoredBracket([point(1, "2026-12-20T07:00:00.000Z")], observation), null);
  assert.equal(pickStoredBracket([point(1, "2026-12-19T17:00:00.000Z"), point(1, "2026-12-20T07:00:00.000Z")], observation), null,
    "a reading more than 12 hours before the time does not count");
});

test("each RWA Pipe fund value and yield used by markets has a stored feed", () => {
  assert.equal(storedFeedFor("buidl", "total_tvl"), "buidl-fund-value");
  assert.equal(storedFeedFor("USDY", "total_tvl"), "usdy-fund-value");
  assert.equal(storedFeedFor("USDY", "apy"), "usdy-yield");
  assert.equal(storedFeedFor("USDY", "volume"), null);
});
