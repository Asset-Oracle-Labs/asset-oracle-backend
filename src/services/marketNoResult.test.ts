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
