import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, test } from "node:test";
import { clearFingerprintCache, fingerprintedSql, queryWithFingerprintCache } from "./fingerprintCache.js";

type Row = Record<string, unknown>;

/** A stand-in database: it holds `table` and answers the fingerprinted SQL the way Postgres does. */
function fakeDatabase(table: { rows: Row[] }) {
  const calls: Array<{ sql: string; values: unknown[]; sentRows: number }> = [];
  const print = () => createHash("md5").update(JSON.stringify(table.rows)).digest("hex");
  return {
    calls,
    query: async (sql: string, values: unknown[] = []) => {
      if (!sql.includes("__ao_fp")) {
        calls.push({ sql, values, sentRows: table.rows.length });
        return { rows: table.rows.map((row) => ({ ...row })) };
      }
      const known = values[values.length - 1];
      const fp = print();
      if (fp === known) {
        calls.push({ sql, values, sentRows: 0 });
        return { rows: [{ __ao_fp: fp, __ao_rn: null }] };
      }
      calls.push({ sql, values, sentRows: table.rows.length });
      if (table.rows.length === 0) return { rows: [{ __ao_fp: fp, __ao_rn: null }] };
      return { rows: table.rows.map((row, index) => ({ __ao_fp: fp, ...row, __ao_rn: String(index + 1) })) };
    },
  };
}

const env = { DB_FINGERPRINT_DISK_CACHE: "false" } as NodeJS.ProcessEnv;

beforeEach(() => clearFingerprintCache());

test("the rows travel once and later calls get them back while nothing changed", async () => {
  const table = { rows: [{ id: "a", question: "Q1" }, { id: "b", question: "Q2" }] };
  const db = fakeDatabase(table);
  const first = await queryWithFingerprintCache(db, "SELECT * FROM market_proposals WHERE status = $1", ["APPROVED"], env);
  const second = await queryWithFingerprintCache(db, "SELECT * FROM market_proposals WHERE status = $1", ["APPROVED"], env);
  assert.deepEqual(first, table.rows);
  assert.deepEqual(second, table.rows);
  assert.deepEqual(db.calls.map((call) => call.sentRows), [2, 0]);
  // The known fingerprint goes in as the parameter after the query's own ones.
  assert.equal(db.calls[0].values.length, 2);
  assert.equal(db.calls[0].values[1], null);
  assert.equal(typeof db.calls[1].values[1], "string");
});

test("a change in the data is returned at once", async () => {
  const table = { rows: [{ id: "a", question: "Q1" }] };
  const db = fakeDatabase(table);
  await queryWithFingerprintCache(db, "SELECT 1", [], env);
  table.rows = [{ id: "a", question: "Q1 edited" }, { id: "c", question: "Q3" }];
  const after = await queryWithFingerprintCache(db, "SELECT 1", [], env);
  assert.deepEqual(after, table.rows);
  table.rows = [];
  assert.deepEqual(await queryWithFingerprintCache(db, "SELECT 1", [], env), []);
});

test("rows keep the query's order and carry none of the helper columns", async () => {
  const table = { rows: [{ id: "z" }, { id: "a" }, { id: "m" }] };
  const db = fakeDatabase(table);
  const rows = await queryWithFingerprintCache(db, "SELECT id FROM t ORDER BY x", [], env);
  assert.deepEqual(rows.map((row) => row.id), ["z", "a", "m"]);
  assert.ok(rows.every((row) => !("__ao_fp" in row) && !("__ao_rn" in row)));
});

test("callers get their own copies, so changing one does not change the kept rows", async () => {
  const db = fakeDatabase({ rows: [{ id: "a", question: "Q1" }] });
  const first = await queryWithFingerprintCache(db, "SELECT 2", [], env);
  first[0].question = "changed by a caller";
  const second = await queryWithFingerprintCache(db, "SELECT 2", [], env);
  assert.equal(second[0].question, "Q1");
});

test("different parameters are kept apart", async () => {
  const db = fakeDatabase({ rows: [{ id: "a" }] });
  await queryWithFingerprintCache(db, "SELECT * FROM t WHERE c = $1", ["x"], env);
  await queryWithFingerprintCache(db, "SELECT * FROM t WHERE c = $1", ["y"], env);
  assert.deepEqual(db.calls.map((call) => call.sentRows), [1, 1]);
});

test("DB_FINGERPRINT_CACHE=false reads the plain query every time", async () => {
  const db = fakeDatabase({ rows: [{ id: "a" }] });
  const off = { ...env, DB_FINGERPRINT_CACHE: "false" } as NodeJS.ProcessEnv;
  await queryWithFingerprintCache(db, "SELECT 3", [], off);
  await queryWithFingerprintCache(db, "SELECT 3", [], off);
  assert.deepEqual(db.calls.map((call) => call.sql), ["SELECT 3", "SELECT 3"]);
});

test("the disk copy lets a new process (a bot run) skip the rows", async () => {
  const diskEnv = { DB_FINGERPRINT_DISK_CACHE: "true" } as NodeJS.ProcessEnv;
  const table = { rows: [{ id: "a", closesAt: new Date("2027-01-01T00:00:00.000Z") }] };
  const db = fakeDatabase(table);
  const sql = `SELECT ${Date.now()} AS run`; // unique key, so earlier runs on this machine do not interfere
  await queryWithFingerprintCache(db, sql, [], diskEnv);
  clearFingerprintCache(); // as if the process ended
  const again = await queryWithFingerprintCache(db, sql, [], diskEnv);
  assert.deepEqual(db.calls.map((call) => call.sentRows), [1, 0]);
  // Timestamps come back from the disk copy as ISO text, which every caller turns into a Date.
  assert.equal(again[0].closesAt, "2027-01-01T00:00:00.000Z");
});

test("the wrapped SQL keeps the query's order and compares with the known fingerprint", () => {
  const sql = fingerprintedSql("SELECT * FROM t WHERE a = $1 ORDER BY b LIMIT $2", 3);
  assert.match(sql, /row_number\(\) OVER \(\) AS __ao_rn FROM \(SELECT \* FROM t WHERE a = \$1 ORDER BY b LIMIT \$2\)/);
  assert.match(sql, /IS DISTINCT FROM \$3::text/);
  assert.match(sql, /ORDER BY __ao_rows\.__ao_rn/);
});
