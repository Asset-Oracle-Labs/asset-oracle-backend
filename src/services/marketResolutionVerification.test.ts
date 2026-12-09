import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const { database } = await import("../config/database.js");
const { initializeMarketResolutionVerificationStore } = await import("./marketResolutionVerification.js");

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;
afterEach(() => { db.query = originalQuery; });

test("market resolution migration uses valid dollar-quote delimiters", async () => {
  const statements: string[] = [];
  db.query = async (sql) => { statements.push(sql); return { rows: [], rowCount: 0 }; };
  await initializeMarketResolutionVerificationStore();
  const migration = statements.find((sql) => sql.includes("DO $$"));
  assert.ok(migration);
  assert.match(migration, /DO \$\$/);
  assert.match(migration, /END \$\$;/);
  assert.ok(statements.every((sql) => !sql.includes("DO $\n")));
});
