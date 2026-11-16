import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgres://test:test@localhost/test";
const { generateApiKey, hashApiKey, FREE_PLAN } = await import("./apiKeys.js");

test("generated keys have the ao_ prefix, are unique and match the accepted format", () => {
  const a = generateApiKey();
  const b = generateApiKey();
  assert.match(a.key, /^ao_[A-Za-z0-9_-]{20,64}$/);
  assert.notEqual(a.key, b.key);
  assert.equal(a.prefix, a.key.slice(0, 10));
});

test("only a hash of the key is ever stored", () => {
  const { key } = generateApiKey();
  const h = hashApiKey(key);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok(!h.includes(key));
  assert.equal(h, hashApiKey(key));
});

test("the free testnet plan has sane limits", () => {
  assert.ok(FREE_PLAN.dailyLimit > FREE_PLAN.perMinute);
  assert.ok(FREE_PLAN.maxKeysPerWallet >= 1);
});
