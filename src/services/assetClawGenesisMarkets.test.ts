import { strict as assert } from "node:assert";
import test from "node:test";
import { mintedSoFar, parseChainPulse, parseNftMints, parseWhales, pulseAt, whaleTradesInWindow } from "./assetClaw.js";

const DAY = 86_400_000;
const end = Date.parse("2026-12-16T06:30:00Z");

test("mints count only kind=mint rows; an unknown page shape is refused, never read as no mints", () => {
  const page = { activity: [
    { kind: "mint", tokenId: "29", ts: new Date(end - DAY).toISOString(), txHash: "0x1" },
    { kind: "transfer", tokenId: "3", ts: new Date(end - 2 * DAY).toISOString(), txHash: "0x2" },
    { kind: "mint", tokenId: "28", ts: Math.floor((end - 30 * DAY) / 1000), txHash: "0x3" },
  ] };
  const parsed = parseNftMints(page)!;
  assert.equal(parsed.rows, 3);
  assert.deepEqual(parsed.mints.map((mint) => mint.tokenId), ["29", "28"]);
  assert.equal(parsed.oldestMs, end - 30 * DAY);
  assert.equal(mintedSoFar(parsed.mints), 29);
  assert.equal(parseNftMints({ error: "nope" }), null);
  assert.deepEqual(parseNftMints([])!.mints, []);
});

test("Pulse reads as a number or an object, with history as objects or pairs", () => {
  assert.deepEqual(parseChainPulse({ pulse: 25 }), { score: 25, label: null, history: [] });
  const reading = parseChainPulse({ pulse: { score: 31, label: "Active", history: [
    { t: Math.floor((end - 10 * 60_000) / 1000), score: 29 }, [end - 2 * 3_600_000, 40],
  ] } })!;
  assert.equal(reading.score, 31);
  assert.equal(reading.label, "Active");
  assert.deepEqual(reading.history, [{ t: end - 2 * 3_600_000, score: 40 }, { t: end - 10 * 60_000, score: 29 }]);
  assert.equal(parseChainPulse({ tvl: 1 }), null);
  assert.equal(parseChainPulse({ pulse: 140 }), null);
});

test("Pulse at the close: the nearer of the last hour's history and a live read soon after", () => {
  const reading = { score: 33, label: "Active", history: [{ t: end - 2 * 3_600_000, score: 40 }, { t: end - 10 * 60_000, score: 29 }] };
  // History 10 minutes before beats a live read 15 minutes after.
  assert.deepEqual(pulseAt(reading, end, end + 15 * 60_000), { score: 29, at: end - 10 * 60_000, source: "history" });
  // A live read 5 minutes after is nearer.
  assert.deepEqual(pulseAt(reading, end, end + 5 * 60_000), { score: 33, at: end + 5 * 60_000, source: "live" });
  // Only stale history and a late read: no value, so validators decide.
  const stale = { ...reading, history: [{ t: end - 2 * 3_600_000, score: 40 }] };
  assert.equal(pulseAt(stale, end, end + 45 * 60_000), null);
  // A read before the close never counts.
  assert.equal(pulseAt(stale, end, end - 60_000), null);
});

test("whale trades: $500 or more inside the 24 hours; unknown shape refused; delay carried", () => {
  const body = { delayedMinutes: 10, trades: [
    { ts: new Date(end - 3_600_000).toISOString(), usd: 4806.45, side: "buy", token: { symbol: "USDT" } },
    { ts: new Date(end - 2 * 3_600_000).toISOString(), usd: 499.99, side: "sell", token: { symbol: "WNT" } },
    { ts: new Date(end - 2 * DAY).toISOString(), usd: 900, side: "buy", token: { symbol: "RWA" } },
    { ts: new Date(end).toISOString(), usd: 700, side: "buy", token: { symbol: "RWA" } },
  ] };
  const parsed = parseWhales(body)!;
  assert.equal(parsed.delayedMinutes, 10);
  assert.equal(parsed.trades[0].ts, end);
  const inWindow = whaleTradesInWindow(parsed.trades, end);
  assert.deepEqual(inWindow.map((trade) => trade.usd), [4806.45]);
  assert.equal(inWindow[0].symbol, "USDT");
  assert.equal(parseWhales({ holder: true }), null);
  assert.deepEqual(parseWhales({ trades: [] })!.trades, []);
});
