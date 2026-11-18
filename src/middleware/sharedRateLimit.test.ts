import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { createSharedRateLimiter } from "./sharedRateLimit.js";

/** A stand-in for PostgreSQL that keeps the counters in memory, the way the SQL does. */
function fakeDatabase() {
  const rows = new Map<string, { windowStart: number; hits: number }>();
  let failing = false;
  return {
    rows,
    fail() { failing = true; },
    async query(sql: string, values: unknown[] = []) {
      if (failing) throw new Error("database unavailable");
      if (sql.includes("CREATE TABLE") || sql.includes("DELETE FROM")) return { rows: [] };
      const [bucket, windowMs] = values as [string, number];
      const now = Date.now();
      const row = rows.get(bucket);
      if (!row || row.windowStart <= now - windowMs) rows.set(bucket, { windowStart: now, hits: 1 });
      else row.hits += 1;
      const current = rows.get(bucket)!;
      return { rows: [{ hits: current.hits, window_start: new Date(current.windowStart).toISOString() }] };
    },
  };
}

function call(limiter: ReturnType<typeof createSharedRateLimiter>, ip: string) {
  return new Promise<{ status: number; passed: boolean }>((resolve) => {
    let status = 200;
    const res = {
      setHeader() { return this; },
      status(code: number) { status = code; return this; },
      json() { resolve({ status, passed: false }); return this; },
    };
    void limiter({ ip, socket: {} } as unknown as Request, res as unknown as Response, () => resolve({ status, passed: true }));
  });
}

test("the shared limit counts across instances and refuses past the maximum", async () => {
  const db = fakeDatabase();
  // Two instances of the API share one database.
  const first = createSharedRateLimiter({ name: "auth", windowMs: 60_000, max: 3, db });
  const second = createSharedRateLimiter({ name: "auth", windowMs: 60_000, max: 3, db });
  assert.equal((await call(first, "1.1.1.1")).passed, true);
  assert.equal((await call(second, "1.1.1.1")).passed, true);
  assert.equal((await call(first, "1.1.1.1")).passed, true);
  const refused = await call(second, "1.1.1.1");
  assert.equal(refused.passed, false);
  assert.equal(refused.status, 429);
  // Another visitor is unaffected.
  assert.equal((await call(first, "2.2.2.2")).passed, true);
});

test("a database outage never locks people out", async () => {
  const db = fakeDatabase();
  db.fail();
  const limiter = createSharedRateLimiter({ name: "auth", windowMs: 60_000, max: 1, db });
  assert.equal((await call(limiter, "1.1.1.1")).passed, true);
  assert.equal((await call(limiter, "1.1.1.1")).passed, true);
});
