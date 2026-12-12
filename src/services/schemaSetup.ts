import { createHash } from "node:crypto";
import { database } from "../config/database.js";

/**
 * Table setup (CREATE TABLE / ALTER TABLE ... IF NOT EXISTS) is safe to repeat, but it is not free: every ALTER TABLE
 * takes an exclusive lock on its table, and while it waits for that lock every read of the table queues behind it.
 * The bot starts a fresh worker process every minute, and each one used to repeat the whole setup, so the markets
 * table was locked about once a minute and the website's market requests waited (6 seconds on 12 Dec 2026; up to
 * about 2 minutes in the database statistics).
 *
 * ensureSchema runs a setup function only when its code has changed since it last ran against this database: the
 * version is a hash of the function's own source, stored in schema_setup_versions. A normal run costs one small read.
 * Set SCHEMA_SETUP_ALWAYS=true to run every setup regardless (for example after restoring an old database copy).
 */
const LOCK_CLASS = 74_210_531;
const SCHEMA_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_setup_versions (
    name TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function schemaVersionOf(setup: (...args: any[]) => unknown, extra = ""): string {
  return createHash("sha256").update(setup.toString()).update("\0").update(extra).digest("hex").slice(0, 32);
}

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

async function storedVersion(db: Queryable, name: string): Promise<string | null> {
  try {
    const result = await db.query("SELECT version FROM schema_setup_versions WHERE name = $1", [name]);
    const version = result.rows[0]?.version;
    return typeof version === "string" ? version : null;
  } catch (error) {
    // The table does not exist yet: nothing has been recorded.
    if ((error as { code?: string } | null)?.code === "42P01") return null;
    throw error;
  }
}

type SchemaDatabase = Queryable & {
  connect: () => Promise<Queryable & { release: () => void }>;
};

/** Builds ensureSchema for one database. The app uses the shared pool below; tests pass a stand-in. */
export function createEnsureSchema(db: SchemaDatabase) {
  const inProcess = new Map<string, Promise<void>>();

  async function runIfChanged(name: string, version: string, setup: () => Promise<void>): Promise<void> {
    const always = process.env.SCHEMA_SETUP_ALWAYS === "true";
    if (!always && await storedVersion(db, name) === version) return;
    const client = await db.connect();
    try {
      // One process runs a changed setup at a time; the others wait, see the new version and skip it.
      await client.query("SELECT pg_advisory_lock($1, hashtext($2))", [LOCK_CLASS, name]);
      try {
        if (!always && await storedVersion(client, name) === version) return;
        await setup();
        await client.query(SCHEMA_TABLE_SQL);
        await client.query(
          `INSERT INTO schema_setup_versions (name, version) VALUES ($1, $2)
           ON CONFLICT (name) DO UPDATE SET version = EXCLUDED.version, applied_at = NOW()`,
          [name, version],
        );
      } finally {
        await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [LOCK_CLASS, name]).catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  return function ensureSchema(name: string, setup: () => Promise<void>, version: string = schemaVersionOf(setup)): Promise<void> {
    const key = `${name}@${version}`;
    let pending = inProcess.get(key);
    if (!pending) {
      pending = runIfChanged(name, version, setup).catch((error: unknown) => {
        inProcess.delete(key);
        throw error;
      });
      inProcess.set(key, pending);
    }
    return pending;
  };
}

export const ensureSchema = createEnsureSchema(database as unknown as SchemaDatabase);
