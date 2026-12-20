import { test } from "node:test";
import assert from "node:assert/strict";
import { JobHealth, healthMessage } from "./jobHealth.js";

test("alerts once after three failures in a row, then once when it recovers", () => {
  const health = new JobHealth();
  const fail = { ok: false as const, reason: "exit code 1" };
  assert.equal(health.record("lifecycle", fail), null);
  assert.equal(health.record("lifecycle", fail), null);
  assert.deepEqual(health.record("lifecycle", fail), { kind: "failing", failures: 3, reason: "exit code 1" });
  assert.equal(health.record("lifecycle", fail), null);
  assert.deepEqual(health.record("lifecycle", { ok: true }), { kind: "recovered", failures: 4 });
  assert.equal(health.record("lifecycle", { ok: true }), null);
});

test("a single failure that recovers sends nothing; a daily job alerts at once", () => {
  const health = new JobHealth();
  assert.equal(health.record("evidence", { ok: false, reason: "timeout" }), null);
  assert.equal(health.record("evidence", { ok: true }), null);
  assert.deepEqual(health.record("generator", { ok: false, reason: "exit code 1" }, 1), { kind: "failing", failures: 1, reason: "exit code 1" });
});

test("messages name the bot and the job", () => {
  const failing = healthMessage("testnet", "lifecycle", { kind: "failing", failures: 3, reason: "exit code 1" });
  assert.match(failing, /Ifá: the lifecycle job is failing[\s\S]*3 times in a row[\s\S]*testnet bot's logs/);
  assert.match(healthMessage("mainnet", "evidence", { kind: "recovered", failures: 2 }), /Òrúnmìlà: the evidence job works again/);
});
