import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
const { createEnsureSchema, schemaVersionOf } = await import("./schemaSetup.js");

function fakeDatabase() {
  const versions = new Map<string, string>();
  const statements: string[] = [];
  const query = async (sql: string, values: unknown[] = []) => {
    statements.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
    if (sql.startsWith("SELECT version FROM schema_setup_versions")) {
      const version = versions.get(String(values[0]));
      return { rows: version ? [{ version }] : [] };
    }
    if (sql.trim().startsWith("INSERT INTO schema_setup_versions")) versions.set(String(values[0]), String(values[1]));
    return { rows: [] };
  };
  return { versions, statements, db: { query, connect: async () => ({ query, release: () => undefined }) } };
}

test("table setup runs once, then is skipped by later worker runs while its code is unchanged", async () => {
  const fake = fakeDatabase();
  let runs = 0;
  const setup = async () => { runs += 1; };
  await createEnsureSchema(fake.db)("markets", setup);
  assert.equal(runs, 1);
  // A new worker process: a fresh ensureSchema against the same database.
  await createEnsureSchema(fake.db)("markets", setup);
  assert.equal(runs, 1);
  assert.equal(fake.versions.get("markets"), schemaVersionOf(setup));
});

test("changed setup code runs again", async () => {
  const fake = fakeDatabase();
  let runs = 0;
  await createEnsureSchema(fake.db)("markets", async () => { runs += 1; });
  await createEnsureSchema(fake.db)("markets", async () => { runs = runs + 1; });
  assert.equal(runs, 2);
});

test("a failed setup is not recorded, so the next run tries again", async () => {
  const fake = fakeDatabase();
  const ensure = createEnsureSchema(fake.db);
  let fail = true;
  const setup = async () => { if (fail) throw new Error("lock timeout"); };
  await assert.rejects(ensure("markets", setup));
  assert.equal(fake.versions.has("markets"), false);
  fail = false;
  await ensure("markets", setup);
  assert.equal(fake.versions.has("markets"), true);
});

test("SCHEMA_SETUP_ALWAYS=true forces the setup", async () => {
  const fake = fakeDatabase();
  let runs = 0;
  const setup = async () => { runs += 1; };
  await createEnsureSchema(fake.db)("markets", setup);
  process.env.SCHEMA_SETUP_ALWAYS = "true";
  try {
    await createEnsureSchema(fake.db)("markets", setup);
  } finally {
    delete process.env.SCHEMA_SETUP_ALWAYS;
  }
  assert.equal(runs, 2);
});
