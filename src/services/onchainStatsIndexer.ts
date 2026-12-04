import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { createPublicClient, http, parseAbiItem, type Log } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { getFeeTokenDecimals } from "./feeToken.js";
import { runPointsEngine } from "./pointsEngine.js";

const EXPECTED_CHAIN_ID = NETWORK.chainId;
const DEFAULT_BATCH_SIZE = 1_000n;
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const CONFIRMATION_DEPTH = 3n;

const stakedEvent = parseAbiItem(
  "event Staked(uint256 indexed marketId, address indexed user, bool yesSide, uint256 grossAmount, uint256 fee, uint256 netAmount)",
);
const finalizedEvent = parseAbiItem(
  "event MarketFinalized(uint256 indexed marketId, uint8 outcome)",
);
const claimedEvent = parseAbiItem(
  "event Claimed(uint256 indexed marketId, address indexed user, uint256 amount)",
);
const refundedEvent = parseAbiItem(
  "event Refunded(uint256 indexed marketId, address indexed user, uint256 amount)",
);
// Asset Oracle Verify (Version 5): validators' votes and final results, for validator points. Stored with the manager
// they belong to; market_id holds the Verify question id and wallet_address the validator.
const voteSubmittedEvent = parseAbiItem(
  "event VoteSubmitted(uint256 indexed questionId, uint8 round, address indexed validator, uint8 outcome, bytes32 evidenceHash, uint8 matchingVotes)",
);
const resultFinalizedEvent = parseAbiItem(
  "event ResultFinalized(uint256 indexed questionId, uint8 outcome, bytes32 evidenceHash, uint8 decidedBy)",
);
const verifyGetter = parseAbiItem("function verify() view returns (address)");
const verifyByManager = new Map<string, `0x${string}` | null>();

const ALL_EVENT_NAMES = "'Staked', 'MarketFinalized', 'Claimed', 'Refunded', 'VoteSubmitted', 'ResultFinalized'";

type IndexedEvent = {
  chainId: number;
  txHash: string;
  logIndex: number;
  eventName: "Staked" | "MarketFinalized" | "Claimed" | "Refunded" | "VoteSubmitted" | "ResultFinalized";
  blockNumber: bigint;
  blockTimestamp: Date;
  marketId: string;
  walletAddress: string | null;
  grossAmount: string | null;
  outcome: number | null;
  yesSide?: boolean | null;
};

function safeIntegerEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function toHexHash(log: Log): string {
  if (!log.transactionHash || log.logIndex === null || log.blockNumber === null) {
    throw new Error("Indexer received a log without canonical transaction/block coordinates.");
  }
  return log.transactionHash.toLowerCase();
}

/**
 * Formats an atomic fee-token amount using the network's token decimals (6 on testnet,
 * read on-chain on mainnet). Returns null rather than guessing when decimals are unknown.
 */
function decimalAmount(raw: string, decimals: number | null = getFeeTokenDecimals()): string | null {
  if (decimals === null) return null;
  const value = BigInt(raw);
  if (decimals === 0) return value.toString();
  const unit = 10n ** BigInt(decimals);
  const whole = value / unit;
  const fraction = (value % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export { decimalAmount };

export async function initializeOnchainStatsIndexer(): Promise<void> {
  const current = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS;
  const managers = current ? [current.toLowerCase()] : [];
  if (!managers.length || managers.some((value) => !/^0x[0-9a-f]{40}$/.test(value))) {
    throw new Error("On-chain stats indexer requires the newly deployed market manager address.");
  }
  // Only the newly deployed canonical manager is indexed for this release.
  for (const managerAddress of managers) {
    try {
      await initializeManagerIndexer(managerAddress);
    } catch (error) {
      console.error(
        `On-chain stats indexer could not initialize manager ${managerAddress}:`,
        error instanceof Error ? error.message : "Unknown error",
      );
      if (managerAddress === current.toLowerCase()) {
        throw error;
      }
    }
  }
}

async function initializeManagerIndexer(managerAddress: string): Promise<void> {
  const configuredChainId = Number(process.env.ASSET_CHAIN_ID || EXPECTED_CHAIN_ID);
  if (configuredChainId !== EXPECTED_CHAIN_ID) {
    throw new Error(`On-chain stats indexer is configured for ${NETWORK.label} (${EXPECTED_CHAIN_ID}).`);
  }

  await database.query(`
    CREATE TABLE IF NOT EXISTS onchain_stats_events (
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      tx_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      event_name TEXT NOT NULL,
      block_number BIGINT NOT NULL,
      block_timestamp TIMESTAMPTZ NOT NULL,
      market_id NUMERIC(78, 0) NOT NULL,
      wallet_address TEXT,
      gross_amount NUMERIC(78, 0),
      outcome SMALLINT,
      PRIMARY KEY (chain_id, tx_hash, log_index)
    )
  `);
  await database.query(`ALTER TABLE onchain_stats_events DROP CONSTRAINT IF EXISTS onchain_stats_events_event_name_check`);
  await database.query(`ALTER TABLE onchain_stats_events ADD CONSTRAINT onchain_stats_events_event_name_check CHECK (event_name IN (${ALL_EVENT_NAMES}))`);
  // Which side each stake took (for "being right" points); null for stakes indexed before this column existed.
  await database.query("ALTER TABLE onchain_stats_events ADD COLUMN IF NOT EXISTS yes_side BOOLEAN");
  await database.query(`
    CREATE INDEX IF NOT EXISTS onchain_stats_events_timestamp_idx
    ON onchain_stats_events (chain_id, manager_address, block_timestamp)
  `);
  await database.query(`
    CREATE INDEX IF NOT EXISTS onchain_stats_events_wallet_idx
    ON onchain_stats_events (chain_id, manager_address, wallet_address)
    WHERE wallet_address IS NOT NULL
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS onchain_stats_cursors (
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      last_scanned_block BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (chain_id, manager_address)
    )
  `);

  const configuredStart = process.env.ASSET_ORACLE_INDEXER_START_BLOCK?.trim();
  if (!configuredStart && NETWORK.defaultStatsIndexerStartBlock === null) {
    throw new Error(`ASSET_ORACLE_INDEXER_START_BLOCK is required on ${NETWORK.label}.`);
  }
  const startBlock = BigInt(configuredStart || String(NETWORK.defaultStatsIndexerStartBlock));
  if (startBlock < 0n) throw new Error("Indexer start block must not be negative.");

  const rpcUrl = getRpcUrl();
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 15_000 }) });
  const actualChainId = await client.getChainId();
  if (actualChainId !== EXPECTED_CHAIN_ID) {
    throw new Error(`Indexer RPC chain ID does not match ${NETWORK.label}.`);
  }
  const code = await client.getCode({ address: managerAddress as `0x${string}` });
  if (!code || code === "0x") throw new Error("Indexer manager address has no contract bytecode.");

  await database.query(
    `INSERT INTO onchain_stats_cursors (chain_id, manager_address, last_scanned_block)
     VALUES ($1, $2, $3)
     ON CONFLICT (chain_id, manager_address) DO NOTHING`,
    [EXPECTED_CHAIN_ID, managerAddress.toLowerCase(), (startBlock - 1n).toString()],
  );

  await database.query(`
    CREATE TABLE IF NOT EXISTS onchain_stats_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const backfill = await database.query(
    `INSERT INTO onchain_stats_migrations (migration_key)
     VALUES ($1) ON CONFLICT (migration_key) DO NOTHING RETURNING migration_key`,
    [`wallet-claim-events-backfill-${EXPECTED_CHAIN_ID}-${managerAddress.toLowerCase()}`],
  );
  // The event index previously tracked only stakes and settlements. Rewind once
  // so historical Claimed/Refunded events are indexed as well; primary keys make
  // re-inserting existing events idempotent.
  if (backfill.rowCount) {
    await database.query(
      `UPDATE onchain_stats_cursors SET last_scanned_block = $3, updated_at = NOW()
       WHERE chain_id = $1 AND manager_address = $2`,
      [EXPECTED_CHAIN_ID, managerAddress.toLowerCase(), (startBlock - 1n).toString()],
    );
  }

  let busy = false;
  const pollOnce = async () => {
    if (busy) return;
    busy = true;
    try {
      const cursorResult = await database.query<{ last_scanned_block: string }>(
        `SELECT last_scanned_block FROM onchain_stats_cursors
         WHERE chain_id = $1 AND manager_address = $2`,
        [EXPECTED_CHAIN_ID, managerAddress.toLowerCase()],
      );
      if (!cursorResult.rows[0]) throw new Error("Indexer cursor is missing.");
      const lastScanned = BigInt(cursorResult.rows[0].last_scanned_block);
      const head = await client.getBlockNumber();
      if (head <= CONFIRMATION_DEPTH || lastScanned >= head - CONFIRMATION_DEPTH) {
        await database.query(
          `UPDATE onchain_stats_cursors SET updated_at = NOW()
           WHERE chain_id = $1 AND manager_address = $2`,
          [EXPECTED_CHAIN_ID, managerAddress.toLowerCase()],
        );
        return;
      }
      const batchSize = BigInt(safeIntegerEnv("ASSET_ORACLE_INDEXER_BATCH_SIZE", Number(DEFAULT_BATCH_SIZE), 100, 2_000));
      const fromBlock = lastScanned + 1n;
      const toBlock = fromBlock + batchSize - 1n < head - CONFIRMATION_DEPTH
        ? fromBlock + batchSize - 1n
        : head - CONFIRMATION_DEPTH;

      if (!verifyByManager.has(managerAddress.toLowerCase())) {
        const verify = await client.readContract({ address: managerAddress as `0x${string}`, abi: [verifyGetter], functionName: "verify" })
          .catch(() => null);
        verifyByManager.set(managerAddress.toLowerCase(), verify && !/^0x0{40}$/i.test(verify) ? verify : null);
      }
      const verifyAddress = verifyByManager.get(managerAddress.toLowerCase()) ?? null;
      const [stakeLogs, finalizedLogs, claimedLogs, refundedLogs, voteLogs, resultLogs] = await Promise.all([
        client.getLogs({ address: managerAddress as `0x${string}`, event: stakedEvent, fromBlock, toBlock }),
        client.getLogs({ address: managerAddress as `0x${string}`, event: finalizedEvent, fromBlock, toBlock }),
        client.getLogs({ address: managerAddress as `0x${string}`, event: claimedEvent, fromBlock, toBlock }),
        client.getLogs({ address: managerAddress as `0x${string}`, event: refundedEvent, fromBlock, toBlock }),
        verifyAddress ? client.getLogs({ address: verifyAddress, event: voteSubmittedEvent, fromBlock, toBlock }) : Promise.resolve([]),
        verifyAddress ? client.getLogs({ address: verifyAddress, event: resultFinalizedEvent, fromBlock, toBlock }) : Promise.resolve([]),
      ]);
      const logs = [
        ...voteLogs.map((log) => ({ log, eventName: "VoteSubmitted" as const })),
        ...resultLogs.map((log) => ({ log, eventName: "ResultFinalized" as const })),
        ...stakeLogs.map((log) => ({ log, eventName: "Staked" as const })),
        ...finalizedLogs.map((log) => ({ log, eventName: "MarketFinalized" as const })),
        ...claimedLogs.map((log) => ({ log, eventName: "Claimed" as const })),
        ...refundedLogs.map((log) => ({ log, eventName: "Refunded" as const })),
      ].sort((a, b) => Number(a.log.blockNumber! - b.log.blockNumber!) ||
        Number(a.log.logIndex! - b.log.logIndex!));

      const timestamps = new Map<string, Date>();
      for (const { log } of logs) {
        const blockNumber = log.blockNumber!;
        const key = blockNumber.toString();
        if (!timestamps.has(key)) {
          const block = await client.getBlock({ blockNumber });
          timestamps.set(key, new Date(Number(block.timestamp) * 1000));
        }
      }

      const rows: IndexedEvent[] = logs.map(({ log, eventName }) => {
        const hash = toHexHash(log);
        const decoded = log as typeof log & { args: Record<string, unknown> };
        const args = decoded.args;
        if (eventName === "Staked") {
          return {
            chainId: EXPECTED_CHAIN_ID, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.marketId), walletAddress: String(args.user).toLowerCase(),
            grossAmount: String(args.grossAmount), outcome: null, yesSide: args.yesSide === true,
          };
        }
        if (eventName === "VoteSubmitted") {
          return {
            chainId: EXPECTED_CHAIN_ID, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.questionId), walletAddress: String(args.validator).toLowerCase(),
            grossAmount: null, outcome: Number(args.outcome),
          };
        }
        if (eventName === "ResultFinalized") {
          return {
            chainId: EXPECTED_CHAIN_ID, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.questionId), walletAddress: null, grossAmount: null, outcome: Number(args.outcome),
          };
        }
        if (eventName === "Claimed" || eventName === "Refunded") {
          return {
            chainId: EXPECTED_CHAIN_ID, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.marketId), walletAddress: String(args.user).toLowerCase(),
            grossAmount: String(args.amount), outcome: null,
          };
        }
        return {
          chainId: EXPECTED_CHAIN_ID, txHash: hash, logIndex: log.logIndex!, eventName,
          blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
          marketId: String(args.marketId), walletAddress: null, grossAmount: null,
          outcome: Number(args.outcome),
        };
      });

      const dbClient = await database.connect();
      try {
        await dbClient.query("BEGIN");
        for (const row of rows) {
          await dbClient.query(
            `INSERT INTO onchain_stats_events
             (chain_id, manager_address, tx_hash, log_index, event_name, block_number,
              block_timestamp, market_id, wallet_address, gross_amount, outcome, yes_side)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING`,
            [
              row.chainId, managerAddress.toLowerCase(), row.txHash, row.logIndex,
              row.eventName, row.blockNumber.toString(), row.blockTimestamp,
              row.marketId, row.walletAddress, row.grossAmount, row.outcome, row.yesSide ?? null,
            ],
          );
        }
        // Points are no longer given when a stake is made: they come when the market settles (pointsEngine.ts).
        await dbClient.query(
          `UPDATE onchain_stats_cursors SET last_scanned_block = $3, updated_at = NOW()
           WHERE chain_id = $1 AND manager_address = $2 AND last_scanned_block = $4`,
          [EXPECTED_CHAIN_ID, managerAddress.toLowerCase(), toBlock.toString(), lastScanned.toString()],
        );
        await dbClient.query("COMMIT");
        // Points v2: settle points for markets, votes and the booster (at most once a minute, never throws).
        void runPointsEngine();
      } catch (error) {
        await dbClient.query("ROLLBACK");
        throw error;
      } finally {
        dbClient.release();
      }
    } catch (error) {
      console.error("On-chain stats indexer batch failed:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      busy = false;
    }
  };

  const intervalMs = safeIntegerEnv("ASSET_ORACLE_INDEXER_POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS, 5_000, 300_000);
  void pollOnce();
  const timer = setInterval(() => void pollOnce(), intervalMs);
  timer.unref();
  console.log(`Persistent ${NETWORK.label} on-chain stats indexer enabled.`);
}

export async function readOnchainDashboardMetrics(managerAddress: string): Promise<{
  totalUsers: number | null;
  tradingVolume24h: string | null;
  totalSettled: number | null;
  totalTradingVolume: string | null;
  lastIndexedBlock: string | null;
  indexerStatus: string;
}> {
  const manager = managerAddress.toLowerCase();
  const managers = [manager];
  const cursor = await database.query<{ last_scanned_block: string; updated_at: Date }>(
    `SELECT last_scanned_block, updated_at FROM onchain_stats_cursors
     WHERE chain_id = $1 AND manager_address = ANY($2::text[])
     ORDER BY last_scanned_block ASC`,
    [EXPECTED_CHAIN_ID, managers],
  );
  if (!cursor.rows[0]) {
    return { totalUsers: null, tradingVolume24h: null, totalSettled: null, totalTradingVolume: null, lastIndexedBlock: null, indexerStatus: "INDEXER_NOT_INITIALIZED" };
  }
  const lastIndexedBlock = cursor.rows[0].last_scanned_block;
  const isStale = cursor.rows.length < managers.length || cursor.rows.some((item) => Date.now() - new Date(item.updated_at).getTime() > 120_000);
  const aggregate = await database.query<{
    total_users: string;
    trading_volume_24h: string;
    total_settled: string;
    total_trading_volume: string;
  }>(
    `SELECT
       COUNT(DISTINCT wallet_address)::text AS total_users,
       COALESCE(SUM(gross_amount) FILTER (WHERE event_name = 'Staked' AND block_timestamp >= NOW() - INTERVAL '24 hours'), 0)::text AS trading_volume_24h,
       COUNT(*) FILTER (WHERE event_name = 'MarketFinalized')::text AS total_settled,
       COALESCE(SUM(gross_amount) FILTER (WHERE event_name = 'Staked'), 0)::text AS total_trading_volume
     FROM onchain_stats_events
     WHERE chain_id = $1 AND manager_address = ANY($2::text[])`,
    [EXPECTED_CHAIN_ID, managers],
  );
  const row = aggregate.rows[0];
  return {
    totalUsers: Number(row.total_users),
    tradingVolume24h: decimalAmount(row.trading_volume_24h),
    totalSettled: Number(row.total_settled),
    totalTradingVolume: decimalAmount(row.total_trading_volume),
    lastIndexedBlock,
    indexerStatus: isStale ? "INDEXER_STALE" : "VERIFIED_ONCHAIN_EVENT_INDEX",
  };
}
