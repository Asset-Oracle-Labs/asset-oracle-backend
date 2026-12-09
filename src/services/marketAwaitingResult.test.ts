import { strict as assert } from "node:assert";
import test from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { database } = await import("../config/database.js");
const { listMarketsAwaitingResult } = await import("./marketStore.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

const db = database as unknown as { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

test("awaiting-result lists closed, unfinalized markets with a bounded window", async () => {
  let seen: { sql: string; values?: unknown[] } | null = null;
  db.query = async (sql, values) => {
    seen = { sql, values };
    return { rows: [{ onchain_market_id: "12", closesAt: new Date("2026-12-01T10:00:00Z") }] };
  };
  const rows = await listMarketsAwaitingResult({ days: 999 });
  assert.deepEqual(rows, [{ marketId: "12", closesAt: "2026-12-01T10:00:00.000Z" }]);
  assert.ok(seen);
  const { sql, values } = seen as { sql: string; values?: unknown[] };
  assert.deepEqual(values, [60, 42421]); // capped and scoped to the default chain
  assert.match(sql, /"closesAt" <= NOW\(\)/);
  assert.match(sql, /NOT EXISTS/);
  assert.match(sql, /transaction_type = 'FINALIZATION'/);
  assert.match(sql, /LIMIT 200/);
});

test("awaiting-result defaults to 14 days", async () => {
  let values: unknown[] | undefined;
  db.query = async (_sql, v) => { values = v; return { rows: [] }; };
  assert.deepEqual(await listMarketsAwaitingResult(), []);
  assert.deepEqual(values, [14, 42421]);
});

test("awaiting-result filters by the contract the caller names", async () => {
  let seen: { sql: string; values?: unknown[] } | null = null;
  db.query = async (sql, values) => { seen = { sql, values }; return { rows: [] }; };
  await listMarketsAwaitingResult({ manager: "0x3636eb0cFB9C5D335A8907F31a7b98E78e25e08d" });
  const { sql, values } = seen as unknown as { sql: string; values: unknown[] };
  assert.deepEqual(values, [14, 42421, "0x3636eb0cfb9c5d335a8907f31a7b98e78e25e08d"]);
  assert.match(sql, /lower\(p\.onchain_manager_address\) = \$3/);
});
