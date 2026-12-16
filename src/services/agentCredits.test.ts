import assert from "node:assert/strict";
import { test } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { database } = await import("../config/database.js");
const { agentCreditsEnabled, formatMicro, isCreditPack, packAtomic, spendCredits, useFreeCall } = await import("./agentCredits.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

const db = database as unknown as { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

test("packs, amounts and the switch", () => {
  assert.equal(isCreditPack(5), true);
  assert.equal(isCreditPack(7), false);
  assert.equal(isCreditPack("5"), false);
  assert.equal(packAtomic(5, 18), 5n * 10n ** 18n);
  assert.equal(packAtomic(1, 6), 1_000_000n);
  assert.throws(() => packAtomic(1, -1));
  assert.equal(formatMicro(5_000n), "0.005");
  assert.equal(formatMicro(12_000_000n), "12");
  assert.equal(formatMicro(1_250_000), "1.25");
  assert.equal(formatMicro(0n), "0");
  assert.equal(agentCreditsEnabled({}, "testnet"), true);
  assert.equal(agentCreditsEnabled({}, "mainnet"), false);
  assert.equal(agentCreditsEnabled({ AGENT_CREDITS_ENABLED: "true" }, "mainnet"), true);
});

test("spending takes credits only when the balance covers the price", async () => {
  const seen: unknown[][] = [];
  db.query = async (sql, values) => {
    seen.push(values ?? []);
    assert.match(sql, /balance_micro >= \$2/);
    return { rows: values?.[1] === "5000" ? [{ balance_micro: "995000" }] : [] };
  };
  assert.equal(await spendCredits("0xABC", 5_000n), 995_000n);
  assert.equal(await spendCredits("0xabc", 10_000_000n), null);
  assert.equal(seen[0][0], "0xabc");
});

test("free calls stop at the daily allowance, and none are given when it is 0", async () => {
  let calls = 0;
  db.query = async () => { calls++; return { rows: [] }; };
  assert.equal(await useFreeCall("ip:1.2.3.4", 0), null);
  assert.equal(calls, 0);
  assert.equal(await useFreeCall("ip:1.2.3.4", 100), null);
  db.query = async () => ({ rows: [{ calls: 3 }] });
  assert.equal(await useFreeCall("ip:1.2.3.4", 100), 3);
});
