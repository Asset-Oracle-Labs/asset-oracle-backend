import assert from "node:assert/strict";
import { test } from "node:test";
const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:5432/test";
const { isFinishedOnChain, safeReason } = await import("./evidenceAttempts.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

test("a market settled, refunded or cancelled on chain needs no evidence on the owner's screen", () => {
  // Market #503 (USDY fund value): no evidence was stored, the validators decided it by hand and it settled on 22 Dec,
  // yet the screen still asked the owner to collect it on 23 Dec.
  assert.equal(isFinishedOnChain({ status: 3 }), true);
  assert.equal(isFinishedOnChain({ status: 4 }), true);
  assert.equal(isFinishedOnChain({ status: 5 }), true);
  for (const status of [0, 1, 2, 6]) assert.equal(isFinishedOnChain({ status }), false);
  assert.equal(isFinishedOnChain(null), false);
  assert.equal(isFinishedOnChain(undefined), false);
});

test("failure reasons keep no links", () => {
  assert.equal(safeReason(new Error("bad https://example.com/?api_key=1 reply")), "bad reply");
});
