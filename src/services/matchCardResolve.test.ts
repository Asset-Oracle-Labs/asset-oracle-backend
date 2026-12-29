import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { resolvableCount } = await import("./matchCardKeeper.js");

// Owner, 29 Dec 2026: the keeper pays for resolveQuestions only when a card has a new result to take.
test("only final results, proposed results past their window and timed-out disputes count", () => {
  const now = Date.parse("2026-12-29T18:00:00Z");
  const sec = (iso: string) => BigInt(Math.floor(Date.parse(iso) / 1000));
  const q = (status: number, extra: Partial<{ proposedAt: bigint; challengePeriod: bigint; disputeFiledAt: bigint }> = {}) =>
    ({ status, proposedAt: 0n, challengePeriod: 0n, disputeFiledAt: 0n, ...extra });
  assert.equal(resolvableCount([q(1), q(1), null], now), 0); // still voting: nothing to send
  assert.equal(resolvableCount([q(4), q(1)], now), 1);
  assert.equal(resolvableCount([q(2, { proposedAt: sec("2026-12-29T13:00:00Z"), challengePeriod: 4n * 3600n })], now), 1);
  assert.equal(resolvableCount([q(2, { proposedAt: sec("2026-12-29T15:00:00Z"), challengePeriod: 4n * 3600n })], now), 0);
  assert.equal(resolvableCount([q(3, { disputeFiledAt: sec("2026-12-20T00:00:00Z") })], now), 1);
  assert.equal(resolvableCount([q(3, { disputeFiledAt: sec("2026-12-28T00:00:00Z") })], now), 0);
});
