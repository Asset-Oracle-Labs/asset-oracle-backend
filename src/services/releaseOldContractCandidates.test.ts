import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { releaseOldContractCandidates } = await import("./marketGenerationStore.js");

test("releases candidates whose market sits on an older contract, scoped to the current contract", async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const executor = { query: async (sql: string, values?: unknown[]) => { calls.push({ sql, values }); return { rows: [], rowCount: 4 }; } };
  const released = await releaseOldContractCandidates(executor, "0xA418e6b107c7455D87f2C6D59941205692E51638");
  assert.equal(released, 4);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].values, ["0xa418e6b107c7455d87f2c6d59941205692e51638"]);
  assert.match(calls[0].sql, /lower\(p\.onchain_manager_address\) <> \$1/);
  assert.match(calls[0].sql, /NOT EXISTS/);
});

test("does nothing without a valid current contract", async () => {
  const executor = { query: async () => { throw new Error("should not query"); } };
  assert.equal(await releaseOldContractCandidates(executor, ""), 0);
  assert.equal(await releaseOldContractCandidates(executor, "not-an-address"), 0);
});
