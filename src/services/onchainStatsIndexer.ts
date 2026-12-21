import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { createPublicClient, fallback, http, parseAbiItem, type Log } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { EVM_CHAINS, type EvmChainConfig } from "../config/chainRegistry.js";
import { getFeeTokenDecimals } from "./feeToken.js";
import { runPointsEngine } from "./pointsEngine.js";
import { nextBatchSize, publicIndexerError } from "./indexerBatch.js";

const DEFAULT_BATCH_SIZE = 1_000n;
const DEFAULT_POLL_INTERVAL_MS = 15_000;

/** The latest problem of each chain's indexer (no RPC address or secret), cleared when a batch succeeds. */
const indexerProblems = new Map<number, { at: string; message: string }>();

/** The latest problem of this chain's event indexer, or null when its last batch worked. */
export function onchainIndexerProblem(chainId: number): { at: string; message: string } | null {
  return indexerProblems.get(chainId) ?? null;
}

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
// A market closed with both sides and its held trading fees were released (gross_amount holds the amount). The weekly
// rewards calculation (services/rewardsProgramme.ts) shares only fees released this way.
const tradingFeesReleasedEvent = parseAbiItem(
  "event TradingFeesReleased(uint256 indexed marketId, uint256 amount)",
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

const ALL_EVENT_NAMES = "'Staked', 'MarketFinalized', 'Claimed', 'Refunded', 'VoteSubmitted', 'ResultFinalized', 'TradingFeesReleased'";

type IndexedEvent = {
  chainId: number;
  txHash: string;
  logIndex: number;
  eventName: "Staked" | "MarketFinalized" | "Claimed" | "Refunded" | "VoteSubmitted" | "ResultFinalized" | "TradingFeesReleased";
  blockNumber: bigint;
  blockTimestamp: Date;
  marketId: string;
  walletAddress: string | null;
  grossAmount: string | null;
  outcome: number | null;
  yesSide?: boolean | null;
  /** The trading fee a Staked event says was charged (atomic units); null for other events. */
  feeAmount?: string | null;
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
  const configuredChains = EVM_CHAINS.filter((chain) => chain.enabled && chain.environment === "mainnet");
  const targets = configuredChains.length
    ? configuredChains.map((chain) => ({ chain, manager: chain.contracts.marketManager }))
    : CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS
      ? [{ chain: undefined, manager: CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS }]
      : [];
  if (!targets.length) throw new Error("On-chain stats indexer has no configured market managers.");
  const failures: string[] = [];
  for (const target of targets) {
    if (!target.manager || !/^0x[0-9a-fA-F]{40}$/.test(target.manager)) {
      failures.push(`chain ${target.chain?.chainId ?? NETWORK.chainId}: market manager is not configured`);
      continue;
    }
    try {
      await initializeManagerIndexer(target.manager.toLowerCase(), target.chain);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      failures.push(`chain ${target.chain?.chainId ?? NETWORK.chainId}: ${message}`);
      console.error(`On-chain stats indexer could not initialize manager ${target.manager}:`, message);
    }
  }
  if (failures.length === targets.length) throw new Error(failures.join("; "));
  if (failures.length) console.warn("Some chain stats indexers did not start:", failures.join("; "));
}

async function initializeManagerIndexer(managerAddress: string, chain?: EvmChainConfig): Promise<void> {
  const chainId = chain?.chainId ?? NETWORK.chainId;
  const chainLabel = chain?.name ?? NETWORK.label;
  // Every configured RPC is used in turn, so one that refuses log queries (BNB's public dataseed nodes do) or is
  // rate limited does not stop the chain's indexer.
  const rpcUrls = chain?.rpcUrls.length ? chain.rpcUrls : [getRpcUrl()];
  const confirmations = BigInt(chain?.confirmations ?? Number(process.env.ASSET_ORACLE_INDEXER_CONFIRMATIONS ?? 3));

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
  // The trading fee each stake paid (from the Staked event), for the weekly rewards; null for older rows.
  await database.query("ALTER TABLE onchain_stats_events ADD COLUMN IF NOT EXISTS fee_amount NUMERIC(78, 0)");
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

  const configuredStart = chain?.deploymentBlocks.marketManager !== undefined
    ? String(chain.deploymentBlocks.marketManager)
    : process.env.ASSET_ORACLE_INDEXER_START_BLOCK?.trim();
  if (!configuredStart && !chain && NETWORK.defaultStatsIndexerStartBlock === null) {
    throw new Error(`ASSET_ORACLE_INDEXER_START_BLOCK is required on ${NETWORK.label}.`);
  }
  if (!configuredStart && chain) throw new Error(`Market manager deployment block is required for ${chain.name}.`);
  const startBlock = BigInt(configuredStart || String(NETWORK.defaultStatsIndexerStartBlock));
  if (startBlock < 0n) throw new Error("Indexer start block must not be negative.");

  const client = createPublicClient({
    transport: fallback(rpcUrls.map((url) => http(url, { timeout: 15_000, retryCount: 1, retryDelay: 500 }))),
  });
  const actualChainId = await client.getChainId();
  if (actualChainId !== chainId) {
    throw new Error(`Indexer RPC chain ID does not match ${chainLabel}.`);
  }
  const code = await client.getCode({ address: managerAddress as `0x${string}` });
  if (!code || code === "0x") throw new Error("Indexer manager address has no contract bytecode.");

  await database.query(
    `INSERT INTO onchain_stats_cursors (chain_id, manager_address, last_scanned_block)
     VALUES ($1, $2, $3)
     ON CONFLICT (chain_id, manager_address) DO NOTHING`,
    [chainId, managerAddress.toLowerCase(), (startBlock - 1n).toString()],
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
    [`wallet-claim-events-backfill-${chainId}-${managerAddress.toLowerCase()}`],
  );
  // The event index previously tracked only stakes and settlements. Rewind once
  // so historical Claimed/Refunded events are indexed as well; primary keys make
  // re-inserting existing events idempotent.
  if (backfill.rowCount) {
    await database.query(
      `UPDATE onchain_stats_cursors SET last_scanned_block = $3, updated_at = NOW()
       WHERE chain_id = $1 AND manager_address = $2`,
      [chainId, managerAddress.toLowerCase(), (startBlock - 1n).toString()],
    );
  }

  let busy = false;
  const maxBatchSize = BigInt(safeIntegerEnv("ASSET_ORACLE_INDEXER_BATCH_SIZE", Number(DEFAULT_BATCH_SIZE), 100, 2_000));
  let batchSize = maxBatchSize;
  const pollOnce = async () => {
    if (busy) return;
    busy = true;
    try {
      const cursorResult = await database.query<{ last_scanned_block: string }>(
        `SELECT last_scanned_block FROM onchain_stats_cursors
         WHERE chain_id = $1 AND manager_address = $2`,
        [chainId, managerAddress.toLowerCase()],
      );
      if (!cursorResult.rows[0]) throw new Error("Indexer cursor is missing.");
      const lastScanned = BigInt(cursorResult.rows[0].last_scanned_block);
      const head = await client.getBlockNumber();
      if (head <= confirmations || lastScanned >= head - confirmations) {
        await database.query(
          `UPDATE onchain_stats_cursors SET updated_at = NOW()
           WHERE chain_id = $1 AND manager_address = $2`,
          [chainId, managerAddress.toLowerCase()],
        );
        return;
      }
      const fromBlock = lastScanned + 1n;
      const toBlock = fromBlock + batchSize - 1n < head - confirmations
        ? fromBlock + batchSize - 1n
        : head - confirmations;

      const verifyCacheKey = `${chainId}:${managerAddress.toLowerCase()}`;
      if (!verifyByManager.has(verifyCacheKey)) {
        const verify = await client.readContract({ address: managerAddress as `0x${string}`, abi: [verifyGetter], functionName: "verify" })
          .catch(() => null);
        verifyByManager.set(verifyCacheKey, verify && !/^0x0{40}$/i.test(verify) ? verify : null);
      }
      const verifyAddress = verifyByManager.get(verifyCacheKey) ?? null;
      // Two log queries per batch, one after the other (not six at once), so public RPCs do not rate limit them.
      // A range the RPC refuses is retried smaller on the next poll.
      const shrinkOnError = (error: unknown): never => {
        batchSize = nextBatchSize(toBlock - fromBlock + 1n, false, maxBatchSize);
        throw error;
      };
      const managerLogs = await client.getLogs({
        address: managerAddress as `0x${string}`,
        events: [stakedEvent, finalizedEvent, claimedEvent, refundedEvent, tradingFeesReleasedEvent],
        fromBlock, toBlock,
      }).catch(shrinkOnError);
      const verifyLogs = verifyAddress
        ? await client.getLogs({ address: verifyAddress, events: [voteSubmittedEvent, resultFinalizedEvent], fromBlock, toBlock })
          .catch(shrinkOnError)
        : [];
      const logs = [...verifyLogs, ...managerLogs]
        .map((log) => ({ log, eventName: log.eventName as IndexedEvent["eventName"] }))
        .sort((a, b) => Number(a.log.blockNumber! - b.log.blockNumber!) ||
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
            chainId: chainId, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.marketId), walletAddress: String(args.user).toLowerCase(),
            grossAmount: String(args.grossAmount), outcome: null, yesSide: args.yesSide === true,
            feeAmount: args.fee === undefined ? null : String(args.fee),
          };
        }
        if (eventName === "VoteSubmitted") {
          return {
            chainId: chainId, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.questionId), walletAddress: String(args.validator).toLowerCase(),
            grossAmount: null, outcome: Number(args.outcome),
          };
        }
        if (eventName === "ResultFinalized") {
          return {
            chainId: chainId, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.questionId), walletAddress: null, grossAmount: null, outcome: Number(args.outcome),
          };
        }
        if (eventName === "TradingFeesReleased") {
          return {
            chainId: chainId, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.marketId), walletAddress: null, grossAmount: String(args.amount), outcome: null,
          };
        }
        if (eventName === "Claimed" || eventName === "Refunded") {
          return {
            chainId: chainId, txHash: hash, logIndex: log.logIndex!, eventName,
            blockNumber: log.blockNumber!, blockTimestamp: timestamps.get(log.blockNumber!.toString())!,
            marketId: String(args.marketId), walletAddress: String(args.user).toLowerCase(),
            grossAmount: String(args.amount), outcome: null,
          };
        }
        return {
          chainId: chainId, txHash: hash, logIndex: log.logIndex!, eventName,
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
              block_timestamp, market_id, wallet_address, gross_amount, outcome, yes_side, fee_amount)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING`,
            [
              row.chainId, managerAddress.toLowerCase(), row.txHash, row.logIndex,
              row.eventName, row.blockNumber.toString(), row.blockTimestamp,
              row.marketId, row.walletAddress, row.grossAmount, row.outcome, row.yesSide ?? null, row.feeAmount ?? null,
            ],
          );
        }
        // Points are no longer given when a stake is made: they come when the market settles (pointsEngine.ts).
        await dbClient.query(
          `UPDATE onchain_stats_cursors SET last_scanned_block = $3, updated_at = NOW()
           WHERE chain_id = $1 AND manager_address = $2 AND last_scanned_block = $4`,
          [chainId, managerAddress.toLowerCase(), toBlock.toString(), lastScanned.toString()],
        );
        await dbClient.query("COMMIT");
        // Points v2: settle points for markets, votes and the booster (at most once a minute, never throws).
        // Every chain earns points (one combined leaderboard); the engine runs at most once a minute.
        void runPointsEngine();
        indexerProblems.delete(chainId);
        batchSize = nextBatchSize(batchSize, true, maxBatchSize);
      } catch (error) {
        await dbClient.query("ROLLBACK");
        throw error;
      } finally {
        dbClient.release();
      }
    } catch (error) {
      const message = publicIndexerError(error);
      indexerProblems.set(chainId, { at: new Date().toISOString(), message });
      console.error(`On-chain stats indexer batch failed on ${chainLabel} (next range ${batchSize} blocks):`, message);
    } finally {
      busy = false;
    }
  };

  const intervalMs = safeIntegerEnv("ASSET_ORACLE_INDEXER_POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS, 5_000, 300_000);
  void pollOnce();
  const timer = setInterval(() => void pollOnce(), intervalMs);
  timer.unref();
  console.log(`Persistent ${chainLabel} on-chain stats indexer enabled.`);
}

export async function readOnchainDashboardMetrics(managerAddress: string, chainId = NETWORK.chainId): Promise<{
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
    [chainId, managers],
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
    [chainId, managers],
  );
  const row = aggregate.rows[0];
  return {
    totalUsers: Number(row.total_users),
    tradingVolume24h: decimalAmount(row.trading_volume_24h, EVM_CHAINS.find((item) => item.chainId === chainId)?.tokens.USDT?.decimals ?? (chainId === NETWORK.chainId ? getFeeTokenDecimals() : null)),
    totalSettled: Number(row.total_settled),
    totalTradingVolume: decimalAmount(row.total_trading_volume, EVM_CHAINS.find((item) => item.chainId === chainId)?.tokens.USDT?.decimals ?? (chainId === NETWORK.chainId ? getFeeTokenDecimals() : null)),
    lastIndexedBlock,
    indexerStatus: isStale ? "INDEXER_STALE" : "VERIFIED_ONCHAIN_EVENT_INDEX",
  };
}
