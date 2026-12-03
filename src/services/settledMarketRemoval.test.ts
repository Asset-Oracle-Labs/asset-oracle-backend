import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED = "true";
process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS ||= "0x1111111111111111111111111111111111111111";
const { settledRetentionDays, isRemovable, decidedAt, removeSettledMarkets } = await import("./settledMarketRemoval.js");
const { currentManager } = await import("./crowdOdds.js");

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 3);
const pools = (status: number, resolvedAt: number | null, outcome = 1) => ({ yes: 10n, no: 5n, total: 15n, outcome, status, resolvedAt });

test("30 days by default on every network; 0 turns it off; never under 7", () => {
  assert.equal(settledRetentionDays({}), 30);
  assert.equal(settledRetentionDays({ SETTLED_MARKET_RETENTION_DAYS: "60" }), 60);
  assert.equal(settledRetentionDays({ SETTLED_MARKET_RETENTION_DAYS: "3" }), 7);
  assert.equal(settledRetentionDays({ SETTLED_MARKET_RETENTION_DAYS: "0" }), 0);
  assert.equal(settledRetentionDays({ SETTLED_MARKET_RETENTION_DAYS: "x" }), 0);
});

test("only final markets decided more than 30 days ago are removable", () => {
  const closes = new Date(now - 40 * DAY);
  assert.equal(isRemovable(pools(3, now - 31 * DAY), closes, 30, now), true); // settled 31 days ago
  assert.equal(isRemovable(pools(3, now - 29 * DAY), closes, 30, now), false); // too recent
  assert.equal(isRemovable(pools(2, now - 60 * DAY), closes, 30, now), false); // disputed: clock not started
  assert.equal(isRemovable(pools(6, now - 60 * DAY), closes, 30, now), false); // arbitration
  assert.equal(isRemovable(pools(1, null), closes, 30, now), false); // closed, not decided
  assert.equal(isRemovable(pools(4, null), closes, 30, now), true); // refunded: counted from close time
  assert.equal(isRemovable(pools(5, null), new Date(now - 10 * DAY), 30, now), false);
  assert.equal(isRemovable(null, closes, 30, now), false);
  assert.equal(isRemovable(pools(3, now - 31 * DAY), closes, 0, now), false); // off
  assert.equal(decidedAt({ resolvedAt: null }, closes), closes.getTime());
});

test("keeps a summary and removes the market in one statement; skips paid and undecided markets", async () => {
  const manager = currentManager();
  assert.ok(manager);
  const sqls: string[] = [];
  const db = {
    query: async <T>(sql: string, values?: unknown[]) => {
      sqls.push(sql);
      if (sql.includes("FROM market_proposals p\n     WHERE")) {
        assert.match(sql, /NOT EXISTS \(SELECT 1 FROM paid_market_submissions/);
        assert.equal(values?.[1], 30);
        return { rows: [
          { id: "a", onchain_market_id: "7", question: "Q7", category: "Crypto", closesAt: new Date(Date.now() - 40 * DAY) },
          { id: "b", onchain_market_id: "8", question: "Q8", category: "Crypto", closesAt: new Date(Date.now() - 40 * DAY) },
        ] as T[], rowCount: 2 };
      }
      if (sql.includes("DELETE FROM market_proposals WHERE id = $3")) {
        assert.match(sql, /INSERT INTO market_outcome_summaries/);
        assert.match(sql, /DELETE FROM market_odds_history/);
        assert.equal(values?.[2], "a");
        return { rows: [] as T[], rowCount: 1 };
      }
      return { rows: [] as T[], rowCount: 0 };
    },
  };
  const readPools = async () => new Map([
    ["7", pools(3, Date.now() - 31 * DAY)],
    ["8", pools(2, Date.now() - 31 * DAY)], // disputed: stays
  ]);
  const removed = await removeSettledMarkets(30, db, readPools as never);
  assert.equal(removed, 1);
  assert.equal(sqls.filter((sql) => sql.includes("DELETE FROM market_proposals")).length, 1);
  assert.equal(await removeSettledMarkets(0, db, readPools as never), 0);
});
