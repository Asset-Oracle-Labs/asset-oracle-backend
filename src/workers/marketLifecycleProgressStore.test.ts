import assert from "node:assert/strict";
import test from "node:test";
import { initializeMarketLifecycleProgressStore } from "./marketLifecycleProgressStore.js";

test("lifecycle progress schema scopes refund and payout cursors by chain and manager", async () => {
  const statements: Array<{ sql: string; values?: unknown[] }> = [];
  await initializeMarketLifecycleProgressStore({
    query: async (sql, values) => { statements.push({ sql, values }); return {}; },
  }, 8453, "0x1234567890123456789012345678901234567890");

  for (const table of ["market_lifecycle_refund_progress", "market_lifecycle_payout_progress"]) {
    assert.ok(statements.some(({ sql }) => sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`) && sql.includes("PRIMARY KEY (chain_id, manager_address, market_id)")));
    assert.ok(statements.some(({ sql }) => sql.includes(`UPDATE ${table} SET chain_id = $1, manager_address = $2`)));
    assert.ok(statements.some(({ sql }) => sql.includes(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey PRIMARY KEY (chain_id, manager_address, market_id)`)));
  }
  assert.deepEqual(statements[0].values, [4_241_000_001]);
  assert.deepEqual(statements.at(-1)?.values, [4_241_000_001]);
});

test("lifecycle progress migration rejects invalid chain IDs and manager addresses", async () => {
  const query = async () => ({});
  await assert.rejects(() => initializeMarketLifecycleProgressStore({ query }, 0, "0x1234567890123456789012345678901234567890"), /positive integer/);
  await assert.rejects(() => initializeMarketLifecycleProgressStore({ query }, 8453, "not-an-address"), /valid EVM address/);
});
