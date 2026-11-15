import { strict as assert } from "node:assert";
import test, { afterEach } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";

const { database } = await import("../config/database.js");
const { generateWithinNextCategory } = await import("./marketGenerationStore.js");

if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

type QueryResult = { rows: Record<string, unknown>[]; rowCount?: number };
type Query = (sql: string, values?: unknown[]) => Promise<QueryResult>;
const db = database as unknown as {
  connect: () => Promise<{ query: Query; release: () => void }>;
};
const originalConnect = db.connect;

afterEach(() => {
  db.connect = originalConnect;
});

test("closed candidates are released for regeneration whether pending, promoted or dismissed", async () => {
  const statements: string[] = [];
  db.connect = async () => ({
    query: async (sql) => {
      statements.push(sql.trim());
      if (sql.includes("SELECT next_category_index")) return { rows: [{ next_category_index: 0 }] };
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  });

  await generateWithinNextCategory(async () => "ok");

  const sweep = statements.find((sql) => sql.includes("SET status='EXPIRED'"));
  assert.ok(sweep, "expected the expiry sweep to run");
  assert.match(sweep, /'PENDING_REVIEW'/);
  assert.match(sweep, /'PROMOTED'/);
  assert.match(sweep, /'DISMISSED'/);
  assert.match(sweep, /<= NOW\(\)/);
});
