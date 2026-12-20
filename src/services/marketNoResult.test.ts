import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { idsNeedingNoResult } = await import("./marketNoResult.js");

test("only refundable and cancelled markets need no result", () => {
  const ids = idsNeedingNoResult([
    { id: "open", status: 0 }, { id: "closed", status: 1 }, { id: "disputed", status: 2 }, { id: "settled", status: 3 },
    { id: "refundable", status: 4 }, { id: "cancelled", status: 5 }, { id: "unknown", status: null }, { id: "missing", status: undefined },
  ]);
  assert.deepEqual([...ids].sort(), ["cancelled", "refundable"]);
});

test("a market with an empty side needs no result even before the bot closes it", async () => {
  const { poolsNeedNoResult } = await import("./marketNoResult.js");
  assert.equal(poolsNeedNoResult({ status: 0, yes: 0n, no: 0n }), true); // nobody staked, still open
  assert.equal(poolsNeedNoResult({ status: 0, yes: 5n, no: 0n }), true); // one side only
  assert.equal(poolsNeedNoResult({ status: 1, yes: 0n, no: 3n }), true);
  assert.equal(poolsNeedNoResult({ status: 0, yes: 5n, no: 3n }), false); // both sides: a result is needed
  assert.equal(poolsNeedNoResult({ status: 4, yes: 5n, no: 3n }), true); // refunded
  assert.equal(poolsNeedNoResult({ status: 5, yes: 5n, no: 3n }), true); // cancelled
  assert.equal(poolsNeedNoResult({ status: 3, yes: 0n, no: 3n }), false); // settled already
  assert.equal(poolsNeedNoResult(null), false); // a failed read keeps the market in
});
