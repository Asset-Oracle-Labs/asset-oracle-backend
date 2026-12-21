import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Reads a list from the database and sends the rows over the network only when they changed.
 *
 * Why: the hosted database (Supabase) counts every byte it sends back as egress, and the free plan allows 5.5 GB a
 * month. The published-market and approved-proposal lists (about 600 rows of 1.2 KB each) were read every few seconds
 * to minutes by the site, the widget and the bot workers, which came to about 20 GB in December 2026 (owner, 21 Dec).
 *
 * How: the query runs inside the database as before, and the database works out an md5 of the full result. When it
 * matches the md5 of the rows this process (or an earlier bot job on the same machine) already holds, the database
 * sends back one short row instead of the whole list, and the kept rows are returned. Every call still checks the
 * live data, so nobody ever sees an older list than before; only the copy over the network is skipped.
 *
 * Only for plain SELECTs whose values survive JSON (text, numbers, booleans, JSON, timestamps, which come back as ISO
 * strings when read from the disk copy). Never for bytea columns.
 */

type Row = Record<string, unknown>;
type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[] }> };
type Entry = { fingerprint: string; rows: Row[] };

const FINGERPRINT_COLUMN = "__ao_fp";
const ORDER_COLUMN = "__ao_rn";
/** Keep at most this many different queries in memory; the oldest goes first. */
const MAX_ENTRIES = 64;

const memory = new Map<string, Entry>();

function cacheDirectory(env: NodeJS.ProcessEnv): string | null {
  // Bot jobs are new processes every run, so a copy on the machine's disk lets the next run reuse the rows.
  if (env.DB_FINGERPRINT_DISK_CACHE === "false") return null;
  return join(tmpdir(), "asset-oracle-query-cache");
}

function keyFor(sql: string, values: readonly unknown[]): string {
  return createHash("sha256").update(sql).update("\u0000").update(JSON.stringify(values)).digest("hex");
}

function remember(key: string, entry: Entry, env: NodeJS.ProcessEnv): void {
  memory.delete(key);
  memory.set(key, entry);
  while (memory.size > MAX_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
  const directory = cacheDirectory(env);
  if (!directory) return;
  try {
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `${key}.json`);
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(entry));
    renameSync(temporary, file);
  } catch {
    // The disk copy is only a saving; without it the next run reads the rows again.
  }
}

function recall(key: string, env: NodeJS.ProcessEnv): Entry | null {
  const inMemory = memory.get(key);
  if (inMemory) return inMemory;
  const directory = cacheDirectory(env);
  if (!directory) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(directory, `${key}.json`), "utf8")) as Partial<Entry>;
    if (typeof parsed.fingerprint !== "string" || !Array.isArray(parsed.rows)) return null;
    const entry = { fingerprint: parsed.fingerprint, rows: parsed.rows as Row[] };
    memory.set(key, entry);
    return entry;
  } catch {
    return null;
  }
}

/** The SQL that returns either the full rows (when changed) or a single row holding only the fingerprint. */
export function fingerprintedSql(sql: string, knownParameter: number): string {
  return `WITH __ao_rows AS MATERIALIZED (
      SELECT __ao_inner.*, row_number() OVER () AS ${ORDER_COLUMN} FROM (${sql}) AS __ao_inner
    ),
    __ao_print AS (
      SELECT md5(COALESCE(string_agg(__ao_rows::text, '|' ORDER BY __ao_rows.${ORDER_COLUMN}), '')) AS ${FINGERPRINT_COLUMN}
        FROM __ao_rows
    )
    SELECT __ao_print.${FINGERPRINT_COLUMN}, __ao_rows.*
      FROM __ao_print
      LEFT JOIN __ao_rows ON __ao_print.${FINGERPRINT_COLUMN} IS DISTINCT FROM $${knownParameter}::text
     ORDER BY __ao_rows.${ORDER_COLUMN}`;
}

/**
 * Runs a read-only SELECT and returns its rows, in the query's own order. The rows travel over the network only when
 * they differ from the copy already held. Each call returns fresh row objects, so callers may change them freely.
 */
export async function queryWithFingerprintCache<T extends Row = Row>(
  executor: Queryable,
  sql: string,
  values: readonly unknown[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<T[]> {
  if (env.DB_FINGERPRINT_CACHE === "false") {
    return (await executor.query(sql, [...values])).rows as T[];
  }
  const key = keyFor(sql, values);
  const known = recall(key, env);
  const result = await executor.query(fingerprintedSql(sql, values.length + 1), [...values, known?.fingerprint ?? null]);
  const fingerprint = result.rows[0]?.[FINGERPRINT_COLUMN];
  if (typeof fingerprint !== "string") {
    // Not the expected shape (should not happen): fall back to a plain read so the caller always gets real rows.
    return (await executor.query(sql, [...values])).rows as T[];
  }
  let rows: Row[];
  if (known && fingerprint === known.fingerprint) {
    rows = known.rows;
  } else {
    rows = result.rows
      .filter((row) => row[ORDER_COLUMN] !== null && row[ORDER_COLUMN] !== undefined)
      .map((row) => {
        const copy: Row = { ...row };
        delete copy[FINGERPRINT_COLUMN];
        delete copy[ORDER_COLUMN];
        return copy;
      });
    remember(key, { fingerprint, rows }, env);
  }
  return rows.map((row) => ({ ...row })) as T[];
}

/** Test helper: forget every kept list in this process. */
export function clearFingerprintCache(): void {
  memory.clear();
}
