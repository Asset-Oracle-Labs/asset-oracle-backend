import test from "node:test";
import assert from "node:assert/strict";
import { onchainRules } from "./onchainRules.js";

// Owner, 29 Dec 2026: shorter rules on-chain, every rule term kept, only the provider query left out.
test("on-chain rules keep every rule term and the proposal id, without the provider query", () => {
  const rule = {
    sourceId: "coingecko", metric: "price_usd", comparison: "gte", targetValue: 100000, currency: "USD",
    observationTime: "2026-12-30T12:00:00.000Z", description: "YES if Bitcoin is at or above $100,000 at 12:00 UTC.",
    query: { endpoint: "/simple/price", params: { ids: "bitcoin", vs_currencies: "usd" }, path: "bitcoin.usd", note: "x".repeat(200) },
  };
  const text = onchainRules({ id: "abc-123", resolvesAt: "2026-12-30T12:05:00.000Z", resolutionRule: rule });
  const parsed = JSON.parse(text);
  assert.equal(parsed.query, undefined);
  assert.equal(parsed.proposalId, "abc-123");
  assert.equal(parsed.description, rule.description);
  for (const key of ["sourceId", "metric", "comparison", "targetValue", "currency", "observationTime"]) assert.deepEqual(parsed[key], (rule as Record<string, unknown>)[key]);
  assert.equal(parsed.resolvesAt, "2026-12-30T12:05:00.000Z");
  assert.ok(text.includes("abc-123")); // the bot's recovery finds a market by its proposal id in the rules
  assert.ok(text.length < JSON.stringify({ ...rule, proposalId: "abc-123" }).length - 250);
  assert.equal(rule.query.path, "bitcoin.usd"); // the proposal itself is unchanged
});
