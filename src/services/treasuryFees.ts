import { createPublicClient, http, parseAbiItem, type Address } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";

/**
 * Milestone 4 fees: every fee the current Markets contract has paid out, from its own events. The amounts are for the
 * owner's Admin page only; the public page shows the fee rules and addresses (getFeeRules).
 *  - TradingFeesReleased(marketId, amount): the 1% trading fee, sent to the treasury once a market closes with both sides
 *    (refunded markets give it back, so it never appears).
 *  - FeesDistributed(marketId, validatorAmount, treasuryAmount): the settlement fee on winners' profit, split between
 *    the validators who decided the result and the treasury.
 * The events are scanned forward from the indexer's start block into fee_events, a little at a time on each request.
 */

const tradingEvent = parseAbiItem("event TradingFeesReleased(uint256 indexed marketId, uint256 amount)");
const distributedEvent = parseAbiItem("event FeesDistributed(uint256 indexed marketId, uint256 validatorAmount, uint256 treasuryAmount)");
const managerViews = [
  { type: "function", name: "treasury", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "validatorRewardPool", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "settlementFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

const BATCH_BLOCKS = 2_000n;
const BATCHES_PER_CALL = 25;
const CONFIRMATIONS = 3n;
const SCAN_EVERY_MS = 60_000;

export type FeeTotals = { trading: string; settlementToValidators: string; settlementToTreasury: string; toTreasury: string; total: string; markets: number };
export type TreasuryReport = {
  manager: string | null;
  treasury: string | null;
  validatorRewardPool: string | null;
  tradingFeePercent: number;
  settlementFeePercent: number | null;
  allTime: FeeTotals;
  last30Days: FeeTotals;
  recent: Array<{ marketId: string; kind: "TRADING" | "SETTLEMENT"; toTreasury: string; toValidators: string; at: string; txHash: string }>;
  scannedToBlock: string | null;
  upToDate: boolean;
};

type FeeRow = { market_id: string; kind: string; to_treasury: string; to_validators: string; block_timestamp: Date; tx_hash: string };

/** Pure: the totals for a set of fee rows (amounts in the token's smallest unit, as strings). */
export function feeTotals(rows: ReadonlyArray<Pick<FeeRow, "market_id" | "kind" | "to_treasury" | "to_validators">>): FeeTotals {
  let trading = 0n; let validators = 0n; let treasurySettlement = 0n;
  for (const row of rows) {
    if (row.kind === "TRADING") trading += BigInt(row.to_treasury);
    else { validators += BigInt(row.to_validators); treasurySettlement += BigInt(row.to_treasury); }
  }
  return {
    trading: trading.toString(),
    settlementToValidators: validators.toString(),
    settlementToTreasury: treasurySettlement.toString(),
    toTreasury: (trading + treasurySettlement).toString(),
    total: (trading + validators + treasurySettlement).toString(),
    markets: new Set(rows.map((row) => row.market_id)).size,
  };
}

let tableReady: Promise<void> | null = null;
function ensureTables(): Promise<void> {
  tableReady ??= (async () => {
    await database.query(`CREATE TABLE IF NOT EXISTS fee_events (
      chain_id INTEGER NOT NULL, manager_address TEXT NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
      market_id NUMERIC(78, 0) NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('TRADING', 'SETTLEMENT')),
      to_treasury NUMERIC(78, 0) NOT NULL, to_validators NUMERIC(78, 0) NOT NULL,
      block_number BIGINT NOT NULL, block_timestamp TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (chain_id, tx_hash, log_index))`);
    await database.query(`CREATE TABLE IF NOT EXISTS fee_event_cursors (
      chain_id INTEGER NOT NULL, manager_address TEXT NOT NULL, last_scanned_block BIGINT NOT NULL,
      PRIMARY KEY (chain_id, manager_address))`);
  })().catch((error) => { tableReady = null; throw error; });
  return tableReady;
}

let lastScan = 0;
let scanning: Promise<void> | null = null;

/** Scans up to 25 × 2,000 blocks of fee events (at most once a minute). Never throws. */
export function scanFeeEvents(now = Date.now()): Promise<void> {
  if (scanning) return scanning;
  if (now - lastScan < SCAN_EVERY_MS) return Promise.resolve();
  lastScan = now;
  scanning = (async () => {
    try {
      const manager = (CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS || "").toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(manager)) return;
      await ensureTables();
      const startRaw = process.env.ASSET_ORACLE_INDEXER_START_BLOCK?.trim();
      const start = startRaw && /^\d+$/.test(startRaw) ? BigInt(startRaw) : 0n;
      await database.query(
        "INSERT INTO fee_event_cursors (chain_id, manager_address, last_scanned_block) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [NETWORK.chainId, manager, (start > 0n ? start - 1n : 0n).toString()],
      );
      const client = createPublicClient({ transport: http(getRpcUrl()) });
      const head = (await client.getBlockNumber()) - CONFIRMATIONS;
      for (let batch = 0; batch < BATCHES_PER_CALL; batch += 1) {
        const cursor = await database.query<{ last_scanned_block: string }>(
          "SELECT last_scanned_block FROM fee_event_cursors WHERE chain_id = $1 AND manager_address = $2", [NETWORK.chainId, manager]);
        const from = BigInt(cursor.rows[0].last_scanned_block) + 1n;
        if (from > head) break;
        const to = from + BATCH_BLOCKS - 1n < head ? from + BATCH_BLOCKS - 1n : head;
        const [trading, distributed] = await Promise.all([
          client.getLogs({ address: manager as Address, event: tradingEvent, fromBlock: from, toBlock: to }),
          client.getLogs({ address: manager as Address, event: distributedEvent, fromBlock: from, toBlock: to }),
        ]);
        const times = new Map<bigint, Date>();
        for (const log of [...trading, ...distributed]) {
          if (log.blockNumber !== null && !times.has(log.blockNumber)) {
            times.set(log.blockNumber, new Date(Number((await client.getBlock({ blockNumber: log.blockNumber })).timestamp) * 1000));
          }
        }
        const db = await database.connect();
        try {
          await db.query("BEGIN");
          for (const log of trading) {
            await db.query(
              `INSERT INTO fee_events VALUES ($1, $2, $3, $4, $5, 'TRADING', $6, 0, $7, $8) ON CONFLICT DO NOTHING`,
              [NETWORK.chainId, manager, log.transactionHash!.toLowerCase(), log.logIndex, log.args.marketId!.toString(), log.args.amount!.toString(), log.blockNumber!.toString(), times.get(log.blockNumber!)],
            );
          }
          for (const log of distributed) {
            await db.query(
              `INSERT INTO fee_events VALUES ($1, $2, $3, $4, $5, 'SETTLEMENT', $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
              [NETWORK.chainId, manager, log.transactionHash!.toLowerCase(), log.logIndex, log.args.marketId!.toString(), log.args.treasuryAmount!.toString(), log.args.validatorAmount!.toString(), log.blockNumber!.toString(), times.get(log.blockNumber!)],
            );
          }
          await db.query("UPDATE fee_event_cursors SET last_scanned_block = $3 WHERE chain_id = $1 AND manager_address = $2", [NETWORK.chainId, manager, to.toString()]);
          await db.query("COMMIT");
        } catch (error) {
          await db.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          db.release();
        }
      }
    } catch (error) {
      console.error("Fee event scan failed:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      scanning = null;
    }
  })();
  return scanning;
}

let addresses: { treasury: string | null; pool: string | null; settlementBps: number | null; at: number } | null = null;

async function contractAddresses(manager: string) {
  if (addresses && Date.now() - addresses.at < 10 * 60_000) return addresses;
  try {
    const client = createPublicClient({ transport: http(getRpcUrl()) });
    const [treasury, pool, bps] = await Promise.all([
      client.readContract({ address: manager as Address, abi: managerViews, functionName: "treasury" }),
      client.readContract({ address: manager as Address, abi: managerViews, functionName: "validatorRewardPool" }),
      client.readContract({ address: manager as Address, abi: managerViews, functionName: "settlementFeeBps" }).catch(() => null),
    ]);
    addresses = { treasury: treasury.toLowerCase(), pool: pool.toLowerCase(), settlementBps: bps === null ? null : Number(bps), at: Date.now() };
  } catch {
    addresses = { treasury: null, pool: null, settlementBps: null, at: Date.now() };
  }
  return addresses;
}

export type FeeRules = { manager: string | null; treasury: string | null; validatorRewardPool: string | null; tradingFeePercent: number; settlementFeePercent: number | null };

/** Public: how fees work and where they go, without any amounts (owner's decision, 5 Dec 2026). */
export async function getFeeRules(): Promise<FeeRules> {
  const manager = (CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS || "").toLowerCase();
  const contract = manager ? await contractAddresses(manager) : null;
  return {
    manager: manager || null,
    treasury: contract?.treasury ?? null,
    validatorRewardPool: contract?.pool ?? null,
    tradingFeePercent: 1,
    settlementFeePercent: contract?.settlementBps === null || contract?.settlementBps === undefined ? null : contract.settlementBps / 100,
  };
}

/** Owner only: fees earned, the split, and recent payments. */
export async function getTreasuryReport(now = Date.now()): Promise<TreasuryReport> {
  const manager = (CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS || "").toLowerCase();
  await ensureTables();
  await scanFeeEvents(now);
  const rows = (await database.query<FeeRow>(
    `SELECT market_id::text, kind, to_treasury::text, to_validators::text, block_timestamp, tx_hash
       FROM fee_events WHERE chain_id = $1 AND manager_address = $2 ORDER BY block_number DESC, log_index DESC`,
    [NETWORK.chainId, manager],
  )).rows;
  const cursor = await database.query<{ last_scanned_block: string }>(
    "SELECT last_scanned_block FROM fee_event_cursors WHERE chain_id = $1 AND manager_address = $2", [NETWORK.chainId, manager]);
  const contract = manager ? await contractAddresses(manager) : null;
  const monthAgo = now - 30 * 24 * 3_600_000;
  let upToDate = false;
  try {
    const head = await createPublicClient({ transport: http(getRpcUrl()) }).getBlockNumber();
    upToDate = Boolean(cursor.rows[0]) && BigInt(cursor.rows[0].last_scanned_block) >= head - 10n;
  } catch { /* unknown */ }
  return {
    manager: manager || null,
    treasury: contract?.treasury ?? null,
    validatorRewardPool: contract?.pool ?? null,
    tradingFeePercent: 1,
    settlementFeePercent: contract?.settlementBps === null || contract?.settlementBps === undefined ? null : contract.settlementBps / 100,
    allTime: feeTotals(rows),
    last30Days: feeTotals(rows.filter((row) => new Date(row.block_timestamp).getTime() >= monthAgo)),
    recent: rows.slice(0, 15).map((row) => ({
      marketId: row.market_id, kind: row.kind as "TRADING" | "SETTLEMENT", toTreasury: row.to_treasury, toValidators: row.to_validators,
      at: new Date(row.block_timestamp).toISOString(), txHash: row.tx_hash,
    })),
    scannedToBlock: cursor.rows[0]?.last_scanned_block ?? null,
    upToDate,
  };
}
