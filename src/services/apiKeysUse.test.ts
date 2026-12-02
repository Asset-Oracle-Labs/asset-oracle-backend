import { strict as assert } from "node:assert";
import test from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { database } = await import("../config/database.js");
const { useApiKey, isWellFormedApiKey, forgetCachedApiKeys } = await import("./apiKeys.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

const db = database as unknown as { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };
const KEY = "ao_" + "a".repeat(32);

test("malformed keys are refused without touching the database", async () => {
  let calls = 0;
  db.query = async () => { calls++; return { rows: [] }; };
  assert.equal(isWellFormedApiKey("hello"), false);
  assert.deepEqual(await useApiKey("not-a-key"), { ok: false, reason: "invalid" });
  assert.equal(calls, 0);
});

test("a key over its minute limit is refused before today's usage is counted; lookups are cached", async () => {
  forgetCachedApiKeys();
  const statements: string[] = [];
  db.query = async (sql) => {
    statements.push(sql);
    if (sql.includes("FROM api_keys")) return { rows: [{ id: 7, plan: null }] };
    return { rows: [{ requests: 3 }] };
  };
  const tooFast = await useApiKey(KEY, { minuteCount: 60 }); // free plan: 60 a minute
  assert.equal(tooFast.ok, false);
  assert.equal(!tooFast.ok && tooFast.reason, "minute");
  assert.equal(statements.filter((sql) => sql.includes("api_key_usage")).length, 0);
  const allowed = await useApiKey(KEY, { minuteCount: 1 });
  assert.deepEqual(allowed.ok && { id: allowed.keyId, used: allowed.used }, { id: "7", used: 3 });
  // The key was looked up once for both calls.
  assert.equal(statements.filter((sql) => sql.includes("FROM api_keys")).length, 1);
});

test("unknown keys are cached as unknown too", async () => {
  forgetCachedApiKeys();
  let lookups = 0;
  db.query = async (sql) => { if (sql.includes("FROM api_keys")) lookups++; return { rows: [] }; };
  const other = "ao_" + "b".repeat(32);
  assert.deepEqual(await useApiKey(other), { ok: false, reason: "invalid" });
  assert.deepEqual(await useApiKey(other), { ok: false, reason: "invalid" });
  assert.equal(lookups, 1);
});
