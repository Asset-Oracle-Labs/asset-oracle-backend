import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import test from "node:test";
import pg from "pg";
import { botJobIdleTimeoutMs, botJobPoolMax, fullRetryDelayMs, isPoolerFullError, poolSettings, retryWhilePoolerFull, supervisorPoolMax } from "./databaseLimits.js";

const FULL = new Error("(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15");

test("a full pooler is recognised; other errors are not", () => {
  assert.equal(isPoolerFullError(FULL), true);
  assert.equal(isPoolerFullError(Object.assign(new Error("sorry, too many clients already"), { code: "53300" })), true);
  assert.equal(isPoolerFullError(new Error("remaining connection slots are reserved for non-replication superuser connections")), true);
  assert.equal(isPoolerFullError(new Error("connect ECONNREFUSED 127.0.0.1:5432")), false);
  assert.equal(isPoolerFullError(new Error("duplicate key value violates unique constraint")), false);
  assert.equal(isPoolerFullError(undefined), false);
});

test("pool sizes: the API defaults to 5, a bot job to 3 (never below 2), the supervisor to 2", () => {
  assert.deepEqual(poolSettings({}), { max: 5, idleTimeoutMillis: 10_000, fullRetryMs: 15_000 });
  assert.equal(poolSettings({ DB_POOL_MAX: "8" }).max, 8);
  assert.equal(poolSettings({ DB_POOL_MAX: "50" }).max, 10);
  assert.equal(poolSettings({ DB_POOL_MAX: "abc" }).max, 5);
  assert.equal(poolSettings({ DB_FULL_RETRY_MS: "0" }).fullRetryMs, 0);
  assert.equal(botJobPoolMax({}), 3);
  assert.equal(botJobPoolMax({ BOT_JOB_DB_POOL_MAX: "1" }), 2);
  assert.equal(botJobPoolMax({ BOT_JOB_DB_POOL_MAX: "4" }), 4);
  assert.equal(botJobIdleTimeoutMs({}), 1_000);
  assert.equal(supervisorPoolMax({}), 2);
});

test("the wait grows from about 250 ms to at most 2 s", () => {
  assert.equal(fullRetryDelayMs(0, () => 1), 250);
  assert.equal(fullRetryDelayMs(0, () => 0), 125);
  assert.equal(fullRetryDelayMs(3, () => 1), 2_000);
  assert.equal(fullRetryDelayMs(10, () => 1), 2_000);
});

function fakeClock() {
  let time = 0;
  const waits: number[] = [];
  return { waits, now: () => time, sleep: async (ms: number) => { waits.push(ms); time += ms; }, random: () => 1 };
}

test("a full pooler is retried until a slot frees up", async () => {
  const clock = fakeClock();
  let tries = 0;
  const result = await retryWhilePoolerFull(async () => {
    tries++;
    if (tries < 3) throw FULL;
    return "client";
  }, { budgetMs: 15_000, ...clock });
  assert.equal(result, "client");
  assert.equal(tries, 3);
  assert.deepEqual(clock.waits, [250, 500]);
});

test("it gives up after the budget, and never retries other errors", async () => {
  const clock = fakeClock();
  await assert.rejects(retryWhilePoolerFull(async () => { throw FULL; }, { budgetMs: 3_000, ...clock }), /EMAXCONNSESSION/);
  assert.ok(clock.waits.reduce((sum, ms) => sum + ms, 0) <= 3_000);
  let tries = 0;
  await assert.rejects(retryWhilePoolerFull(async () => { tries++; throw new Error("ECONNREFUSED"); }, { budgetMs: 15_000, ...fakeClock() }), /ECONNREFUSED/);
  assert.equal(tries, 1);
  tries = 0;
  await assert.rejects(retryWhilePoolerFull(async () => { tries++; throw FULL; }, { budgetMs: 15_000, ...fakeClock(), stopped: () => true }));
  assert.equal(tries, 1);
  await assert.rejects(retryWhilePoolerFull(async () => { throw FULL; }, { budgetMs: 0, ...fakeClock() }), /EMAXCONNSESSION/);
});

test("the shared pool retries a full pooler for queries and for connect()", async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  process.env.DB_FULL_RETRY_MS = "5000";
  const { database } = await import("./database.js");
  const base = pg.Pool.prototype as unknown as { connect: (...args: unknown[]) => unknown };
  const original = base.connect;
  let refusals = 0;
  let released = 0;
  const fakeClient = () => Object.assign(new EventEmitter(), {
    query: (_text: string, _values: unknown, callback: (error: Error | undefined, result: { rows: unknown[] }) => void) => callback(undefined, { rows: [{ ok: 1 }] }),
    release: () => { released++; },
  });
  base.connect = function (this: unknown, ...args: unknown[]) {
    if (args.length > 0) throw new Error("the retrying pool should only ask for a promise");
    if (refusals < 2) { refusals++; return Promise.reject(FULL); }
    return Promise.resolve(fakeClient());
  };
  try {
    const result = await database.query("SELECT 1 AS ok");
    assert.deepEqual(result.rows, [{ ok: 1 }]);
    assert.equal(refusals, 2);
    assert.equal(released, 1);
    refusals = 0;
    const client = await database.connect();
    client.release();
    assert.equal(released, 2);
  } finally {
    base.connect = original;
    delete process.env.DB_FULL_RETRY_MS;
  }
});
