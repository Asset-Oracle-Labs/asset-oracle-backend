import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { EARLY_TESTERS_SNAPSHOT } from "../config/earlyTesters.js";
import { isTeamWallet } from "./referralEligibility.js";
import { ensureQuickTables, QUICK_STATE } from "./quickRoundsPoints.js";

/**
 * "Early Tester" badge (testnet incentives, approved 7 Dec 2026). On testnet a wallet earns it, for good, once it
 * has at least 5 settled predictions (markets that settled YES or NO, plus Quick Rounds that ended UP or DOWN).
 * The list is kept in `early_testers` and published at GET /api/engagement/early-testers. At mainnet launch the
 * list is copied into src/config/earlyTesters.ts, so the same wallets keep the badge on mainnet.
 */

export const EARLY_TESTER_MIN_SETTLED = 5;

let lastRefresh = 0;
let tableReady = false;

async function ensureTable(): Promise<void> {
  if (tableReady) return;
  await database.query(`
    CREATE TABLE IF NOT EXISTS early_testers (
      wallet TEXT PRIMARY KEY, settled INTEGER NOT NULL, qualified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  tableReady = true;
}

/** Pure: whether a count of settled predictions earns the badge. */
export function qualifiesAsEarlyTester(settled: number): boolean {
  return settled >= EARLY_TESTER_MIN_SETTLED;
}

/** Testnet only, at most every 15 minutes: adds wallets that now have 5+ settled predictions. */
export async function refreshEarlyTesters(now = Date.now()): Promise<number> {
  if (NETWORK.name !== "testnet" || now - lastRefresh < 15 * 60_000) return 0;
  lastRefresh = now;
  await ensureTable();
  await ensureQuickTables();
  const rows = await database.query<{ wallet: string; settled: string }>(
    `WITH markets AS (
       SELECT lower(s.wallet_address) AS wallet, COUNT(DISTINCT s.manager_address || ':' || s.market_id::text) AS n
         FROM onchain_stats_events s
         JOIN onchain_stats_events f ON f.chain_id = s.chain_id AND f.manager_address = s.manager_address
          AND f.market_id = s.market_id AND f.event_name = 'MarketFinalized' AND f.outcome IN (1, 2)
        WHERE s.chain_id = $1 AND s.event_name = 'Staked' AND s.wallet_address IS NOT NULL
        GROUP BY 1),
     quick AS (
       SELECT b.wallet, COUNT(DISTINCT b.contract || ':' || b.round::text) AS n
         FROM quick_round_bets b JOIN quick_round_results r ON r.contract = b.contract AND r.round = b.round
        WHERE r.state IN ($2, $3)
        GROUP BY 1),
     total AS (
       SELECT wallet, SUM(n) AS settled FROM (SELECT * FROM markets UNION ALL SELECT * FROM quick) x GROUP BY wallet)
     SELECT t.wallet, t.settled::text FROM total t
      WHERE t.settled >= $4 AND NOT EXISTS (SELECT 1 FROM early_testers e WHERE e.wallet = t.wallet)`,
    [NETWORK.chainId, QUICK_STATE.UP, QUICK_STATE.DOWN, EARLY_TESTER_MIN_SETTLED],
  );
  let added = 0;
  for (const row of rows.rows) {
    if (isTeamWallet(row.wallet)) continue;
    const inserted = await database.query(
      "INSERT INTO early_testers (wallet, settled) VALUES ($1, $2) ON CONFLICT (wallet) DO NOTHING",
      [row.wallet, Number(row.settled)],
    );
    added += inserted.rowCount ?? 0;
  }
  if (added > 0) console.log(`Early testers: ${added} new wallet(s).`);
  return added;
}

/** Whether a wallet has the badge: the testnet list, or (on mainnet) the snapshot carried over at launch. */
export async function isEarlyTester(wallet: string): Promise<boolean> {
  const address = wallet.trim().toLowerCase();
  if (EARLY_TESTERS_SNAPSHOT.has(address)) return true;
  if (NETWORK.name !== "testnet") return false;
  await ensureTable();
  const row = await database.query("SELECT 1 FROM early_testers WHERE wallet = $1", [address]).catch(() => ({ rows: [] }));
  return row.rows.length > 0;
}

/** The full list, oldest first, for the mainnet copy. */
export async function listEarlyTesters(): Promise<Array<{ wallet: string; settled: number; qualifiedAt: string }>> {
  if (NETWORK.name !== "testnet") return [...EARLY_TESTERS_SNAPSHOT].map((wallet) => ({ wallet, settled: 0, qualifiedAt: "" }));
  await ensureTable();
  const rows = await database.query<{ wallet: string; settled: number; qualified_at: Date }>(
    "SELECT wallet, settled, qualified_at FROM early_testers ORDER BY qualified_at, wallet",
  );
  return rows.rows.map((row) => ({ wallet: row.wallet, settled: row.settled, qualifiedAt: new Date(row.qualified_at).toISOString() }));
}
