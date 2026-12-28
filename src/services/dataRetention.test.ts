import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { retentionDays, runRetention, RETENTION_STEPS, runChainCopyRetention, CHAIN_COPY_STEPS, CHAIN_COPY_DAYS } = await import("./dataRetention.js");

test("testnet cleans after 15 days by default; mainnet only when asked; never under 7 days", () => {
  assert.equal(retentionDays({}, "testnet"), 15);
  assert.equal(retentionDays({}, "mainnet"), 0);
  assert.equal(retentionDays({ DB_RETENTION_DAYS: "30" }, "mainnet"), 30);
  assert.equal(retentionDays({ DB_RETENTION_DAYS: "2" }, "testnet"), 7);
  assert.equal(retentionDays({ DB_RETENTION_DAYS: "0" }, "testnet"), 0);
  assert.equal(retentionDays({ DB_RETENTION_DAYS: "abc" }, "testnet"), 0);
});

test("never deletes markets, keys, referrals, Telegram connections or votes", () => {
  const protectedTables = /market_proposals|api_keys|referral|telegram_wallet_links|verify_votes|validator_source_links|market_lifecycle_transactions/;
  for (const step of RETENTION_STEPS) assert.doesNotMatch(step.sql.split("WHERE")[0], protectedTables);
  const evidence = RETENTION_STEPS.find((step) => step.table === "market_data_evidence")!;
  assert.match(evidence.sql, /market_data_evidence_reviews/); // reviewed evidence kept
  assert.match(evidence.sql, /n\.retrieved_at > e\.retrieved_at/); // newest per market kept
  const candidates = RETENTION_STEPS.find((step) => step.table === "market_generation_candidates")!;
  assert.match(candidates.sql, /status <> 'PENDING_REVIEW'/);
  // A long market's record stays while the market is open, so the generator never opens a second copy of it.
  assert.match(candidates.sql, /\(proposal->>'closesAt'\)::timestamptz < NOW\(\)\)/);
});

test("runs in batches, keeps going after a failing step, and does nothing when off", async () => {
  const calls: string[] = [];
  let evidenceBatches = 0;
  const db = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes("DELETE FROM market_data_evidence")) { evidenceBatches += 1; return { rowCount: evidenceBatches === 1 ? 2_000 : 5 }; }
      if (sql.includes("notification_log")) throw new Error("relation does not exist");
      return { rowCount: 1 };
    },
  };
  const deleted = await runRetention(15, db);
  assert.equal(deleted.market_data_evidence, 2_005);
  assert.equal(deleted.notification_log, 0);
  assert.equal(deleted.data_feed_attempts, 1);
  assert.deepEqual(await runRetention(0, db), {});
});

test("the Asset Chain copy goes after 10 days, blocks last, keeping the boundary block and the cursor", () => {
  assert.equal(CHAIN_COPY_DAYS, 10);
  assert.deepEqual(CHAIN_COPY_STEPS.map((step) => step.table),
    ["asset_chain_transfers", "asset_chain_logs", "asset_chain_transactions", "asset_chain_wallets", "asset_chain_blocks"]);
  for (const step of CHAIN_COPY_STEPS) {
    assert.doesNotMatch(step.sql, /asset_chain_indexer_cursors/);
    assert.match(step.sql, /block_timestamp < NOW\(\) - make_interval\(days => \$1\)/);
  }
  assert.match(CHAIN_COPY_STEPS.at(-1)!.sql, /t\.block_number < c\.cutoff/);
  assert.match(CHAIN_COPY_STEPS.find((step) => step.table === "asset_chain_wallets")!.sql, /t\.last_seen_block <= c\.cutoff/);
});

test("the chain copy clean-up runs with 10 days whatever DB_RETENTION_DAYS says, and skips when the indexer never ran", async () => {
  const values: unknown[] = [];
  const tables: string[] = [];
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("pg_class")) return { rowCount: 1 };
      values.push(params?.[0]);
      tables.push(sql.match(/DELETE FROM (\w+)/)![1]);
      return { rowCount: 3 };
    },
  };
  const deleted = await runChainCopyRetention(db);
  assert.equal(deleted.asset_chain_transactions, 3);
  assert.equal(tables.at(-1), "asset_chain_blocks");
  assert.ok(values.every((value) => value === 10));
  const none = { query: async (sql: string) => ({ rowCount: sql.includes("pg_class") ? 0 : 99 }) };
  assert.deepEqual(await runChainCopyRetention(none), {});
});
