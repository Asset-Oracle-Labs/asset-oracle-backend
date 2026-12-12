import { test } from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { eventItems, pointItems } = await import("./walletNotifications.js");
const { refundedPredictionPoints, predictionPoints } = await import("./pointsEngine.js");

const at = new Date("2026-12-11T10:00:00Z");
const row = (event_name: string, market_id: string, extra: Partial<{ amount: string; outcome: number }> = {}) =>
  ({ event_name, market_id, amount: extra.amount ?? null, outcome: extra.outcome ?? null, at, tx_hash: `0x${market_id}`, log_index: 0, question: `Q${market_id}` });

test("payouts and refunds become paid and refunded items with amounts", () => {
  const items = eventItems([row("Claimed", "5", { amount: "12500000" }), row("Refunded", "6", { amount: "3000000" })], 42421, 6);
  assert.deepEqual(items.map((item) => [item.kind, item.amount, item.question]), [["paid", "12.5", "Q5"], ["refunded", "3", "Q6"]]);
});

test("a result shows only for a market without a payout or refund, and never for INVALID", () => {
  const items = eventItems([
    row("MarketFinalized", "5", { outcome: 1 }), row("Claimed", "5", { amount: "1000000" }),
    row("MarketFinalized", "7", { outcome: 2 }), row("MarketFinalized", "8", { outcome: 3 }),
  ], 42421, 6);
  assert.deepEqual(items.map((item) => `${item.kind}:${item.marketId}:${item.outcome ?? ""}`), ["paid:5:", "result:7:NO"]);
});

test("points are one item per kind per day", () => {
  const items = pointItems([{ event_type: "MARKET_REFUNDED", day: "2026-12-12", points: "30", at }, { event_type: "QUICK_ROUND", day: "2026-12-12", points: "0", at }], 42421);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.pointsFor, "refunded predictions");
  assert.equal(items[0]!.points, 30);
});

test("a refunded prediction earns half of a settled one, without the winning bonus", () => {
  assert.equal(refundedPredictionPoints(1), 5);
  assert.equal(refundedPredictionPoints(10), 10);
  assert.equal(refundedPredictionPoints(100), 30);
  assert.equal(refundedPredictionPoints(0.5), 0);
  assert.equal(refundedPredictionPoints(20), Math.floor(predictionPoints(20, false) / 2));
});
