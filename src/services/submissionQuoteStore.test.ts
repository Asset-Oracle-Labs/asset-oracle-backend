import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const { database } = await import("../config/database.js");
const { initializeSubmissionQuoteStore } = await import("./submissionQuoteStore.js");

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;
afterEach(() => { db.query = originalQuery; });

test("submission quote migration preserves broad allowlists and adds chain ID safely", async () => {
  const statements: string[] = [];
  db.query = async (sql) => { statements.push(sql); return { rows: [], rowCount: 0 }; };
  await initializeSubmissionQuoteStore();
  const create = statements.find((sql) => sql.includes("CREATE TABLE IF NOT EXISTS paid_submission_quotes"));
  assert.ok(create);
  assert.match(create, /chain_id INTEGER NOT NULL CHECK \(chain_id > 0\)/);
  assert.ok(statements.some((sql) => sql.includes("paid_submission_quotes_network_allowed")));
  assert.ok(statements.some((sql) => sql.includes("paid_submission_quotes_token_allowed")));
  assert.ok(statements.every((sql) => !sql.includes("DO $")));
});
