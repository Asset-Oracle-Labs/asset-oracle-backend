import { strict as assert } from "node:assert";
import test from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { database } = await import("../config/database.js");
const { dropWronglySeededBacklog, LEGACY_SEED_REASON, LEGACY_V3_MANAGER_ADDRESS } = await import("./marketStore.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>;
const db = database as unknown as { connect: () => Promise<{ query: Query; release: () => void }> };

function fakeClient(firstRun: boolean, seeded: string[], automated: number) {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  db.connect = async () => ({
    query: async (sql, values = []) => {
      statements.push({ sql, values });
      if (sql.includes("market_store_migrations")) return { rows: firstRun ? [{ migration_key: values[0] }] : [] };
      if (sql.includes("UPDATE market_publish_attempts")) return { rows: seeded.map((id) => ({ proposal_id: id })) };
      if (sql.includes("UPDATE market_proposals")) return { rows: [], rowCount: automated };
      return { rows: [] };
    },
    release: () => undefined,
  });
  return statements;
}

test("the wrongly seeded V5 backlog is closed once: generated proposals set aside, person-made ones retried", async () => {
  const statements = fakeClient(true, ["a", "b", "c"], 2);
  const result = await dropWronglySeededBacklog({ chainId: 42421, managerAddress: "0x3636eb0cFB9C5D335A8907F31a7b98E78e25e08d" });
  assert.deepEqual(result, { dropped: 2, retried: 1 });
  const attempts = statements.find((s) => s.sql.includes("UPDATE market_publish_attempts"))!;
  assert.equal(attempts.values[2], LEGACY_SEED_REASON);
  assert.match(attempts.sql, /transaction_hash IS NULL/);
  const proposals = statements.find((s) => s.sql.includes("UPDATE market_proposals"))!;
  assert.match(proposals.sql, /origin = 'AUTOMATED'/);
  assert.match(proposals.sql, /onchain_market_id IS NULL/);
  assert.deepEqual(proposals.values[0], ["a", "b", "c"]);
});

test("the repair runs only once per manager and never on the V3 contract", async () => {
  const again = fakeClient(false, ["a"], 1);
  assert.deepEqual(await dropWronglySeededBacklog({ chainId: 42421, managerAddress: "0x3636eb0cFB9C5D335A8907F31a7b98E78e25e08d" }), { dropped: 0, retried: 0 });
  assert.equal(again.filter((s) => s.sql.includes("UPDATE")).length, 0);
  const v3 = fakeClient(true, ["a"], 1);
  assert.deepEqual(await dropWronglySeededBacklog({ chainId: 42421, managerAddress: LEGACY_V3_MANAGER_ADDRESS }), { dropped: 0, retried: 0 });
  assert.equal(v3.length, 0);
});
