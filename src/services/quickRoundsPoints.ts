import { createPublicClient, getAddress, http, parseAbi, parseAbiItem } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { configuredQuickAssets, QUICK_ASSETS, type QuickAsset } from "./quickRoundsPrice.js";

/**
 * Quick Rounds points (testnet incentives, approved 7 Dec 2026). Every Quick Rounds contract's Bet events are read
 * from the chain; when a round ends UP or DOWN each wallet in it earns 2 points, plus 3 when it called the winning
 * side. Refunded rounds earn nothing, a bet needs at least 1 whole unit, and Quick Rounds give at most 100 points a
 * wallet a day (Lagos time), inside the overall 500 daily cap. Only bets placed after this started count.
 */

export const QUICK_DAILY_CAP = 100;
export const QUICK_PLAYED_POINTS = 2;
export const QUICK_RIGHT_POINTS = 3;
const CONFIRMATIONS = 3n;
const MAX_BLOCKS_PER_RUN = 2_000n;
/** Rounds are only checked once their end price has had time to land (end + 2 minutes). */
const SETTLE_AFTER_SECONDS = 300 + 120;
/** A round still without a result 40 minutes after it ended is refunded by the contract; stop asking after that. */
const GIVE_UP_AFTER_SECONDS = 300 + 40 * 60;

/** Contract states from QuickRounds.sol. */
export const QUICK_STATE = { UP: 4, DOWN: 5, REFUND: 6 } as const;

/** Public testnet contracts, used for any asset this service has no Quick Rounds address set for (the web service).
 *  BNB (11 Dec 2026) has none until its testnet contract is deployed: set QUICK_ROUNDS_BNB_ADDRESS for it. */
const TESTNET_DEFAULTS: Partial<Record<QuickAsset, string>> = {
  BTC: "0x8476E5dE5f083b3547A1F7f5D1a84C348B5984b2",
  ETH: "0x053Fcfb3909CdA25eAAbeb3dA515e04a19e0F674",
  GOLD: "0x1237f24776AC16BA56B48AD69B7A874a1DE34Ba0",
  SOL: "0xB6ae6A1ABa92706Df58439a9f6F79a0FEe27630b",
};

/** Pure: points for one settled Quick Round. */
export function quickRoundPoints(right: boolean): number {
  return QUICK_PLAYED_POINTS + (right ? QUICK_RIGHT_POINTS : 0);
}

/** Pure: how much of a Quick Rounds award fits under both the Quick Rounds cap and the overall daily cap. */
export function quickCapped(points: number, quickToday: number, roomUnderDailyCap: number): number {
  return Math.max(0, Math.min(points, QUICK_DAILY_CAP - Math.max(0, quickToday), roomUnderDailyCap));
}

/** The Quick Rounds contracts to read: each configured one, and on the Asset Chain testnet the public testnet contract
 *  for any asset left unset (so setting only QUICK_ROUNDS_BNB_ADDRESS keeps the other four). Mainnet: configured only. */
export function quickContracts(env: NodeJS.ProcessEnv = process.env): Array<{ asset: QuickAsset; address: string }> {
  const configured = configuredQuickAssets(env).filter((item) => /^0x[0-9a-fA-F]{40}$/.test(item.address));
  if (NETWORK.name !== "testnet" || NETWORK.customChain) return configured;
  const byAsset = new Map(configured.map((item) => [item.asset, item.address]));
  return (Object.keys(QUICK_ASSETS) as QuickAsset[]).flatMap((asset) => {
    const address = byAsset.get(asset) ?? TESTNET_DEFAULTS[asset];
    return address ? [{ asset, address }] : [];
  });
}

const betEvent = parseAbiItem("event Bet(uint64 indexed round, address indexed account, bool up, uint256 amount)");
const abi = parseAbi([
  "function getRound(uint64 round) view returns (uint256 upPool, uint256 downPool, uint256 roundFeeBps, uint256 startPrice, uint8 startSource, uint256 endPrice, uint8 endSource, uint8 state)",
  "function token() view returns (address)",
  "function decimals() view returns (uint8)",
]);

let tablesReady = false;
export async function ensureQuickTables(): Promise<void> {
  if (tablesReady) return;
  await database.query(`
    CREATE TABLE IF NOT EXISTS quick_round_bets (
      contract TEXT NOT NULL, asset TEXT NOT NULL, round BIGINT NOT NULL, wallet TEXT NOT NULL, up BOOLEAN NOT NULL,
      amount NUMERIC(78, 0) NOT NULL, block_number BIGINT NOT NULL, log_index INTEGER NOT NULL,
      PRIMARY KEY (contract, block_number, log_index)
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS quick_round_bets_round_idx ON quick_round_bets (contract, round)");
  await database.query("CREATE INDEX IF NOT EXISTS quick_round_bets_wallet_idx ON quick_round_bets (wallet)");
  await database.query(`
    CREATE TABLE IF NOT EXISTS quick_round_results (
      contract TEXT NOT NULL, round BIGINT NOT NULL, state SMALLINT NOT NULL, checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (contract, round)
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS quick_round_cursors (contract TEXT PRIMARY KEY, last_block BIGINT NOT NULL, decimals SMALLINT)`);
  tablesReady = true;
}

type Credit = (wallet: string, eventKey: string, points: number, metadata: Record<string, unknown>) => Promise<number>;

/** One pass: read new bets, then award points for rounds that have ended. Returns how many wallet-rounds were paid. */
export async function runQuickRoundsPoints(credit: Credit): Promise<number> {
  const contracts = quickContracts();
  if (contracts.length === 0) return 0;
  await ensureQuickTables();
  const client = createPublicClient({ transport: http(getRpcUrl(), { timeout: 15_000 }) });
  const head = await client.getBlockNumber();
  const safeHead = head > CONFIRMATIONS ? head - CONFIRMATIONS : 0n;
  const nowSeconds = Number((await client.getBlock({ blockNumber: safeHead })).timestamp);
  let paid = 0;
  for (const { asset, address } of contracts) {
    const contract = getAddress(address);
    const key = contract.toLowerCase();
    try {
      // Cursor: starts at the current block, so only bets from now on count.
      let cursor = await database.query<{ last_block: string; decimals: number | null }>("SELECT last_block::text, decimals FROM quick_round_cursors WHERE contract = $1", [key]);
      if (!cursor.rows[0]) {
        const token = await client.readContract({ address: contract, abi, functionName: "token" });
        const decimals = await client.readContract({ address: token, abi, functionName: "decimals" });
        await database.query("INSERT INTO quick_round_cursors (contract, last_block, decimals) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [key, safeHead.toString(), decimals]);
        cursor = await database.query("SELECT last_block::text, decimals FROM quick_round_cursors WHERE contract = $1", [key]);
      }
      const last = BigInt(cursor.rows[0]!.last_block);
      const decimals = Number(cursor.rows[0]!.decimals ?? 18);
      if (last < safeHead) {
        const toBlock = last + MAX_BLOCKS_PER_RUN < safeHead ? last + MAX_BLOCKS_PER_RUN : safeHead;
        const logs = await client.getLogs({ address: contract, event: betEvent, fromBlock: last + 1n, toBlock });
        for (const log of logs) {
          const { round, account, up, amount } = log.args;
          if (round === undefined || !account || up === undefined || amount === undefined) continue;
          await database.query(
            `INSERT INTO quick_round_bets (contract, asset, round, wallet, up, amount, block_number, log_index)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
            [key, asset, round.toString(), account.toLowerCase(), up, amount.toString(), log.blockNumber!.toString(), log.logIndex],
          );
        }
        await database.query("UPDATE quick_round_cursors SET last_block = $2 WHERE contract = $1", [key, toBlock.toString()]);
      }

      // Rounds that ended and have no result stored yet.
      const due = await database.query<{ round: string }>(
        `SELECT DISTINCT b.round::text FROM quick_round_bets b
          WHERE b.contract = $1 AND b.round + $2 <= $3
            AND NOT EXISTS (SELECT 1 FROM quick_round_results r WHERE r.contract = b.contract AND r.round = b.round)
          ORDER BY 1 LIMIT 40`,
        [key, SETTLE_AFTER_SECONDS, nowSeconds],
      );
      const unit = 10n ** BigInt(decimals);
      for (const { round } of due.rows) {
        const result = await client.readContract({ address: contract, abi, functionName: "getRound", args: [BigInt(round)] });
        const state = Number(result[7]);
        const settled = state === QUICK_STATE.UP || state === QUICK_STATE.DOWN;
        if (!settled && state !== QUICK_STATE.REFUND) {
          // Still waiting for a price; the contract refunds it after the deadline, so check again later.
          if (Number(round) + GIVE_UP_AFTER_SECONDS > nowSeconds) continue;
        }
        if (settled) {
          const bets = await database.query<{ wallet: string; up: boolean; amount: string }>(
            "SELECT wallet, bool_or(up) AS up, SUM(amount)::text AS amount FROM quick_round_bets WHERE contract = $1 AND round = $2 GROUP BY wallet",
            [key, round],
          );
          for (const bet of bets.rows) {
            if (BigInt(bet.amount.split(".")[0] ?? "0") < unit) continue;
            const right = bet.up === (state === QUICK_STATE.UP);
            const credited = await credit(bet.wallet, `quick:${key}:${round}:${bet.wallet}`, quickRoundPoints(right), {
              asset, contract: key, round: Number(round), side: bet.up ? "UP" : "DOWN", result: state === QUICK_STATE.UP ? "UP" : "DOWN", right,
            });
            if (credited > 0) paid += 1;
          }
        }
        await database.query(
          "INSERT INTO quick_round_results (contract, round, state) VALUES ($1, $2, $3) ON CONFLICT (contract, round) DO NOTHING",
          [key, round, settled || state === QUICK_STATE.REFUND ? state : QUICK_STATE.REFUND],
        );
      }
    } catch (error) {
      console.warn(`Quick Rounds points (${asset}) skipped:`, error instanceof Error ? error.message : "unknown error");
    }
  }
  return paid;
}
