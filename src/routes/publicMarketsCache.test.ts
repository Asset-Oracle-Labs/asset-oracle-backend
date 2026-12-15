import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { publicListAction } = await import("./markets.js");

test("the shared market list: fresh for 20 seconds, then served while one refresh runs, rebuilt after 5 minutes", () => {
  const now = 1_000_000;
  assert.equal(publicListAction(null, now), "build");
  assert.equal(publicListAction(now - 5_000, now), "fresh");
  assert.equal(publicListAction(now - 25_000, now), "stale");
  assert.equal(publicListAction(now - 6 * 60_000, now), "build");
});
