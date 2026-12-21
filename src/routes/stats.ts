import { Router } from "express";
import { createPublicClient, formatUnits, http, isAddress } from "viem";
import { formatIndexedAmount, normalizeManagerAddresses, getWalletIndexerStatus } from "./walletHistory.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { EVM_CHAINS, createEvmPublicClient } from "../config/chainRegistry.js";
import { positionPayout, winnerPayout } from "../services/payoutMath.js";

const statsRouter = Router();
const EXPECTED_CHAIN_ID = NETWORK.chainId;
const MARKET_MANAGER_ABI = [{
  type: "function",
  name: "marketCount",
  stateMutability: "view",
  inputs: [],
  outputs: [{ name: "", type: "uint256" }],
}] as const;

/** Return only verified chain metrics; no synthetic dashboard numbers. */

const WALLET_ACCOUNT_ABI = [
  { type: "function", name: "marketCount", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "settlementFeeBps", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  // Markets V5 only (its Asset Oracle Verify address): V5 charges the settlement fee on the winners' profit.
  { type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" }, { name: "stablecoin", type: "uint8" },
    { name: "question", type: "string" }, { name: "resolutionRules", type: "string" }, { name: "evidenceSource", type: "string" },
    { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" }, { name: "resolvedAt", type: "uint64" },
    { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" }, { name: "totalStaked", type: "uint256" },
    { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" }, { name: "evidenceHash", type: "bytes32" }
  ] }] },
  { type: "function", name: "positions", stateMutability: "view", inputs: [{ name: "", type: "uint256" }, { name: "", type: "address" }], outputs: [{ name: "yes", type: "uint256" }, { name: "no", type: "uint256" }, { name: "claimed", type: "bool" }] },
  { type: "function", name: "stablecoins", stateMutability: "view", inputs: [{ name: "", type: "uint8" }], outputs: [{ name: "token", type: "address" }, { name: "decimals", type: "uint8" }, { name: "enabled", type: "bool" }] }
] as const;

/**
 * Market ids this wallet staked in, from the on-chain event index, or null when the index is
 * off, behind, or unreadable (the caller then reads every market, as before).
 */
async function indexedStakedMarketIds(
  client: { getBlockNumber: () => Promise<bigint> },
  manager: string,
  wallet: string,
  chainId: number,
): Promise<number[] | null> {
  if (process.env.ONCHAIN_STATS_INDEXER_ENABLED !== "true") return null;
  try {
    const managers = normalizeManagerAddresses(manager, []);
    const database = (await import("../config/database.js")).database;
    const cursors = await database.query<{ manager_address: string; last_scanned_block: string; updated_at: Date }>(
      "SELECT manager_address, last_scanned_block::text, updated_at FROM onchain_stats_cursors WHERE chain_id = $1 AND manager_address = ANY($2::text[])",
      [chainId, managers],
    );
    if (getWalletIndexerStatus(managers, cursors.rows, await client.getBlockNumber(), Date.now()) !== "VERIFIED_ONCHAIN_EVENT_INDEX") return null;
    const result = await database.query<{ market_id: string }>(
      `SELECT DISTINCT market_id::text AS market_id FROM onchain_stats_events
       WHERE chain_id = $1 AND manager_address = $2 AND wallet_address = $3 AND event_name = 'Staked'`,
      [chainId, manager.toLowerCase(), wallet],
    );
    return result.rows.map((row) => Number(row.market_id)).filter((id) => Number.isSafeInteger(id)).sort((a, b) => a - b);
  } catch {
    return null;
  }
}

statsRouter.get("/wallet/:address", async (req, res) => {
  const address = req.params.address;
  if (!isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required." });
  const requestedChainId = req.query.chainId;
  const explicitChainSelection = requestedChainId !== undefined;
  if (explicitChainSelection && typeof requestedChainId !== "string") {
    return res.status(400).json({ error: "Provide exactly one chainId.", code: "INVALID_CHAIN" });
  }
  const chainId = explicitChainSelection ? Number(requestedChainId) : EXPECTED_CHAIN_ID;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    return res.status(400).json({ error: "A valid chainId is required.", code: "INVALID_CHAIN" });
  }
  const selectedChain = explicitChainSelection
    ? EVM_CHAINS.find((chain) => chain.enabled && chain.environment === "mainnet" && chain.chainId === chainId)
    : undefined;
  const isLegacyDefaultChain = chainId === EXPECTED_CHAIN_ID;
  if (explicitChainSelection && !selectedChain && !isLegacyDefaultChain) {
    return res.status(400).json({ error: "Unsupported or unconfigured mainnet chainId.", code: "UNSUPPORTED_CHAIN" });
  }
  const manager = selectedChain?.contracts.marketManager
    ?? (isLegacyDefaultChain ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS : undefined);
  const rpcUrl = selectedChain?.rpcUrls[0] ?? (isLegacyDefaultChain ? getRpcUrl() : undefined);
  const configuredChainId = selectedChain?.chainId
    ?? (isLegacyDefaultChain ? Number(process.env.ASSET_CHAIN_ID || EXPECTED_CHAIN_ID) : undefined);
  if (configuredChainId !== chainId || !rpcUrl) {
    return res.status(503).json({ error: "Verified chain RPC configuration is not available.", code: "RPC_CHAIN_ID_CONFIGURATION_MISMATCH" });
  }
  if (!manager || !isAddress(manager)) {
    return res.status(503).json({ error: "Verified market manager is not configured for this chain.", code: "VERIFIED_MARKET_MANAGER_NOT_CONFIGURED" });
  }

  try {
    const client = explicitChainSelection
      ? createEvmPublicClient(chainId)
      : createPublicClient({ transport: http(rpcUrl, { timeout: 15_000 }) });
    if (await client.getChainId() !== chainId) return res.status(503).json({ error: "Configured RPC chain ID does not match the selected chain.", code: "RPC_CHAIN_ID_MISMATCH" });
    const code = await client.getCode({ address: manager });
    if (!code || code === "0x") return res.status(503).json({ error: "Verified market manager contract was not found." });
    const count = Number(await client.readContract({ address: manager, abi: WALLET_ACCOUNT_ABI, functionName: "marketCount" }));
    const settlementFeeBps = await client.readContract({ address: manager, abi: WALLET_ACCOUNT_ABI, functionName: "settlementFeeBps" });
    if (!Number.isSafeInteger(count) || count < 0 || count > 5000) return res.status(503).json({ error: "Market count is outside the supported account-history range." });

    const usesChainIndexer = (selectedChain !== undefined || isLegacyDefaultChain) &&
      manager.toLowerCase() === (selectedChain?.contracts.marketManager ?? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS)?.toLowerCase();
    const indexedManagers = isLegacyDefaultChain && usesChainIndexer
      ? normalizeManagerAddresses(manager, [])
      : [manager.toLowerCase()];
    const managerCounts = new Map<string, number>([[manager.toLowerCase(), count]]);
    let positionsComplete = true;

    // Read positions from each configured manager independently. Old positions
    // remain owned by their original contract; this endpoint never migrates funds.
    for (const managerAddress of indexedManagers) {
      if (managerAddress === manager.toLowerCase()) continue;
      try {
        const legacyCode = await client.getCode({ address: managerAddress as `0x${string}` });
        if (!legacyCode || legacyCode === "0x") {
          positionsComplete = false;
          continue;
        }
        const legacyCount = Number(await client.readContract({
          address: managerAddress as `0x${string}`,
          abi: WALLET_ACCOUNT_ABI,
          functionName: "marketCount",
        }));
        if (!Number.isSafeInteger(legacyCount) || legacyCount < 0 || legacyCount > 5000) {
          positionsComplete = false;
          continue;
        }
        managerCounts.set(managerAddress, legacyCount);
      } catch {
        positionsComplete = false;
      }
    }

    // Which contracts charge the settlement fee on profit (Markets V5): read once per contract per request.
    const feeOnProfitByManager = new Map<string, Promise<boolean>>();
    const feeOnProfit = (managerAddress: string) => {
      let pending = feeOnProfitByManager.get(managerAddress);
      if (!pending) {
        pending = client.readContract({ address: managerAddress as `0x${string}`, abi: WALLET_ACCOUNT_ABI, functionName: "verify" })
          .then(() => true, () => false);
        feeOnProfitByManager.set(managerAddress, pending);
      }
      return pending;
    };
    const positions: Array<Record<string, unknown>> = [];
    const claimable: Array<Record<string, unknown>> = [];
    const wallet = address.toLowerCase();
    // When the event indexer is on and caught up, read only the markets this wallet staked in
    // (from its Staked events) instead of every market on the manager.
    const stakedMarketIds = usesChainIndexer && process.env.ONCHAIN_STATS_INDEXER_ENABLED === "true"
      ? await indexedStakedMarketIds(client, manager, wallet, chainId)
      : null;
    for (const [managerAddress, marketCount] of managerCounts) {
      const marketIds = stakedMarketIds && managerAddress === manager.toLowerCase()
        ? stakedMarketIds.filter((id) => id >= 1 && id <= marketCount)
        : Array.from({ length: marketCount }, (_, index) => index + 1);
      for (let start = 0; start < marketIds.length; start += 10) {
        const ids = marketIds.slice(start, start + 10);
        const batch = await Promise.all(ids.map(async (id) => {
          try {
            const contractAddress = managerAddress as `0x${string}`;
            const [marketRaw, positionRaw] = await Promise.all([
              client.readContract({ address: contractAddress, abi: WALLET_ACCOUNT_ABI, functionName: "getMarket", args: [BigInt(id)] }),
              client.readContract({ address: contractAddress, abi: WALLET_ACCOUNT_ABI, functionName: "positions", args: [BigInt(id), address] }),
            ]);
            const market = marketRaw as unknown as readonly unknown[] & {
              id?: bigint; stablecoin?: number; question?: string; totalYes?: bigint; totalNo?: bigint;
              totalStaked?: bigint; outcome?: number; status?: number; resolvedAt?: bigint; challengePeriod?: bigint;
            };
            const stablecoinId = Number(market.stablecoin ?? market[3]);
            const question = String(market.question ?? market[4] ?? "");
            const totalYes = BigInt(market.totalYes ?? market[10] as bigint);
            const totalNo = BigInt(market.totalNo ?? market[11] as bigint);
            const totalStake = BigInt(market.totalStaked ?? market[12] as bigint);
            const outcome = Number(market.outcome ?? market[13]);
            const status = Number(market.status ?? market[14]);
            const resolvedAt = BigInt(market.resolvedAt ?? market[9] as bigint);
            const challengePeriod = BigInt(market.challengePeriod ?? market[8] as bigint);
            const challengeElapsed = status === 2 && [1, 2, 3].includes(outcome) && resolvedAt > 0n && BigInt(Math.floor(Date.now() / 1000)) >= resolvedAt + challengePeriod;
            const claimableStatus = status === 3 || status === 4 || status === 5 || challengeElapsed;
            const position = positionRaw as unknown as readonly [bigint, bigint, boolean];
            const yes = position[0];
            const no = position[1];
            const claimed = position[2];
            if (yes === 0n && no === 0n) return null;
            const coin = await client.readContract({ address: contractAddress, abi: WALLET_ACCOUNT_ABI, functionName: "stablecoins", args: [stablecoinId] });
            const decimals = Number((coin as unknown as readonly [string, number, boolean])[1]);
            // payout: what this position is owed once the market is final, claimed or not, so the site can show
            // the amount paid after a claim. claimableAmount stays what is still left to claim (0 once claimed).
            const payout = await positionPayout(
              { final: claimableStatus, status, outcome, yes, no, totalYes, totalNo },
              async (winningStake, winningPool) => winnerPayout(winningStake, winningPool, totalStake, BigInt(settlementFeeBps), await feeOnProfit(managerAddress)),
            );
            const row = {
              managerAddress, marketId: id, question, yesStake: formatUnits(yes, decimals),
              noStake: formatUnits(no, decimals), status, outcome,
              claimed, timestamp: resolvedAt ? new Date(Number(resolvedAt) * 1000).toISOString() : null,
              tokenDecimals: decimals, claimableAmount: formatUnits(claimed ? 0n : payout, decimals),
              payoutAmount: formatUnits(payout, decimals),
            };
            positions.push(row);
            if (claimableStatus && !claimed) claimable.push(row);
            return row;
          } catch {
            positionsComplete = false;
            return null;
          }
        }));
        void batch;
      }
    }

    let history: Array<Record<string, unknown>> = [];
    let historyStatus = usesChainIndexer
      ? (process.env.ONCHAIN_STATS_INDEXER_ENABLED === "true" ? "INDEX_UNAVAILABLE" : "INDEXER_DISABLED")
      : "CHAIN_INDEXER_NOT_CONFIGURED";
    if (usesChainIndexer && process.env.ONCHAIN_STATS_INDEXER_ENABLED === "true") {
      try {
        const indexedManagers = normalizeManagerAddresses(manager, []);
        const database = (await import("../config/database.js")).database;
        const result = await database.query<{
          manager_address: string; event_name: string; tx_hash: string; block_number: string; block_timestamp: Date;
          market_id: string; gross_amount: string | null; outcome: number | null;
        }>(`SELECT manager_address, event_name, tx_hash, block_number::text, block_timestamp, market_id::text, gross_amount::text, outcome
            FROM onchain_stats_events
            WHERE chain_id = $1 AND manager_address = ANY($2::text[]) AND wallet_address = $3
            ORDER BY block_number DESC, log_index DESC LIMIT 250`, [chainId, indexedManagers, wallet]);
        const historyDecimals = new Map<string, Promise<number | null>>();
        const resolveHistoryDecimals = (managerAddress: string, marketId: string): Promise<number | null> => {
          const key = `${managerAddress.toLowerCase()}:${marketId}`;
          const cached = historyDecimals.get(key);
          if (cached) return cached;
          const lookup = (async (): Promise<number | null> => {
            try {
              const marketRaw = await client.readContract({
                address: managerAddress as `0x${string}`,
                abi: WALLET_ACCOUNT_ABI,
                functionName: "getMarket",
                args: [BigInt(marketId)],
              });
              const market = marketRaw as unknown as readonly unknown[] & { stablecoin?: number };
              const stablecoinId = Number(market.stablecoin ?? market[3]);
              if (!Number.isInteger(stablecoinId) || stablecoinId < 0 || stablecoinId > 255) return null;
              const coin = await client.readContract({
                address: managerAddress as `0x${string}`,
                abi: WALLET_ACCOUNT_ABI,
                functionName: "stablecoins",
                args: [stablecoinId],
              });
              const decimals = Number((coin as unknown as readonly [string, number, boolean])[1]);
              return Number.isInteger(decimals) && decimals >= 0 && decimals <= 255 ? decimals : null;
            } catch {
              return null;
            }
          })();
          historyDecimals.set(key, lookup);
          return lookup;
        };
        history = await Promise.all(result.rows.map(async (row) => {
          const decimals = row.gross_amount === null ? null : await resolveHistoryDecimals(row.manager_address, row.market_id);
          return {
            type: row.event_name, transactionHash: row.tx_hash, blockNumber: row.block_number,
            managerAddress: row.manager_address,
            timestamp: new Date(row.block_timestamp).toISOString(), marketId: row.market_id,
            amount: formatIndexedAmount(row.gross_amount, decimals),
            outcome: row.outcome,
          };
        }));
        const cursorResult = await database.query<{
          manager_address: string; last_scanned_block: string; updated_at: Date;
        }>("SELECT manager_address, last_scanned_block::text, updated_at FROM onchain_stats_cursors WHERE chain_id = $1 AND manager_address = ANY($2::text[])", [chainId, indexedManagers]);
        const headBlock = await client.getBlockNumber();
        historyStatus = getWalletIndexerStatus(indexedManagers, cursorResult.rows, headBlock, Date.now());
      } catch {
        historyStatus = "INDEX_UNAVAILABLE";
      }
    }
    return res.json({ address: wallet, chainId, positions, claimable, positionsStatus: positionsComplete ? "VERIFIED_ONCHAIN_POSITIONS" : "PARTIAL_ONCHAIN_POSITIONS", history, historyStatus });
  } catch {
    return res.status(503).json({ error: "Wallet history could not be retrieved from the verified chain RPC." });
  }
});

statsRouter.get("/dashboard", async (req, res) => {
  let totalMarkets: number | null = null;
  let totalMarketsStatus = "AWAITING_VERIFIED_ONCHAIN_MARKET_MANAGER";
  let totalUsers: number | null = null;
  let tradingVolume24h: string | null = null;
  let totalSettled: number | null = null;
  let totalTradingVolume: string | null = null;
  let indexerStatus = "AWAITING_VERIFIED_ONCHAIN_INDEX";
  let lastIndexedBlock: string | null = null;

  const requestedChainId = req.query.chainId;
  const explicitChainSelection = requestedChainId !== undefined;
  const parsedChainId = explicitChainSelection && typeof requestedChainId === "string"
    ? Number(requestedChainId)
    : EXPECTED_CHAIN_ID;
  if (explicitChainSelection && typeof requestedChainId !== "string") {
    return res.status(400).json({ error: "Provide exactly one chainId.", code: "INVALID_CHAIN" });
  }
  if (!Number.isSafeInteger(parsedChainId) || parsedChainId <= 0) {
    return res.status(400).json({ error: "A valid chainId is required.", code: "INVALID_CHAIN" });
  }

  const selectedChain = explicitChainSelection
    ? EVM_CHAINS.find((chain) => chain.enabled && chain.environment === "mainnet" && chain.chainId === parsedChainId)
    : undefined;
  const isLegacyDefaultChain = parsedChainId === EXPECTED_CHAIN_ID;
  if (explicitChainSelection && !selectedChain && !isLegacyDefaultChain) {
    return res.status(400).json({ error: "Unsupported or unconfigured mainnet chainId.", code: "UNSUPPORTED_CHAIN" });
  }

  const managerAddress = selectedChain?.contracts.marketManager
    ?? (isLegacyDefaultChain ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS : undefined);
  const rpcUrl = selectedChain?.rpcUrls[0]
    ?? (isLegacyDefaultChain ? getRpcUrl() : undefined);
  const configuredChainId = selectedChain?.chainId
    ?? (isLegacyDefaultChain ? Number(process.env.ASSET_CHAIN_ID || EXPECTED_CHAIN_ID) : undefined);

  // Validate the selected chain configuration before manager presence. This preserves
  // the legacy mismatch signal and prevents an absent manager from masking a bad chain ID.
  if (configuredChainId !== undefined && configuredChainId !== parsedChainId) {
    totalMarketsStatus = "RPC_CHAIN_ID_CONFIGURATION_MISMATCH";
  } else if (!rpcUrl || configuredChainId === undefined) {
    totalMarketsStatus = "RPC_CHAIN_ID_CONFIGURATION_MISMATCH";
  } else if (!managerAddress || !isAddress(managerAddress)) {
    totalMarketsStatus = "VERIFIED_MARKET_MANAGER_NOT_CONFIGURED";
  } else {
    try {
      const client = explicitChainSelection
        ? createEvmPublicClient(parsedChainId)
        : createPublicClient({ transport: http(rpcUrl, { timeout: 10_000 }) });
      const actualChainId = await client.getChainId();
      if (actualChainId !== parsedChainId) {
        totalMarketsStatus = "RPC_CHAIN_ID_MISMATCH";
      } else {
        const code = await client.getCode({ address: managerAddress as `0x${string}` });
        if (!code || code === "0x") {
          totalMarketsStatus = "MARKET_MANAGER_CODE_NOT_FOUND";
        } else {
          const count = await client.readContract({
            address: managerAddress as `0x${string}`,
            abi: MARKET_MANAGER_ABI,
            functionName: "marketCount",
          });
          const safeCount = Number(count);
          if (Number.isSafeInteger(safeCount) && safeCount >= 0) {
            totalMarkets = safeCount;
            totalMarketsStatus = "VERIFIED_ONCHAIN_MARKET_MANAGER";
          } else totalMarketsStatus = "ONCHAIN_MARKET_COUNT_OUT_OF_RANGE";
        }
      }
    } catch {
      totalMarketsStatus = "ONCHAIN_MARKET_COUNT_UNAVAILABLE";
    }
  }

  // Read aggregates from the cursor and event partition for the selected manager and chain.
  // Never reuse the default chain's metrics for another network.
  const indexerManager = managerAddress && isAddress(managerAddress) ? managerAddress : undefined;
  const selectedIndexerEnabled = (selectedChain !== undefined || isLegacyDefaultChain) &&
    indexerManager !== undefined &&
    (selectedChain ? selectedChain.contracts.marketManager?.toLowerCase() === indexerManager.toLowerCase()
      : indexerManager.toLowerCase() === CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.toLowerCase());
  if (selectedIndexerEnabled && process.env.ONCHAIN_STATS_INDEXER_ENABLED === "true") {
    try {
      const { readOnchainDashboardMetrics } = await import("../services/onchainStatsIndexer.js");
      const metrics = await readOnchainDashboardMetrics(indexerManager!, parsedChainId);
      indexerStatus = metrics.indexerStatus;
      lastIndexedBlock = metrics.lastIndexedBlock;
      if (indexerStatus === "VERIFIED_ONCHAIN_EVENT_INDEX") {
        totalUsers = metrics.totalUsers;
        tradingVolume24h = metrics.tradingVolume24h;
        totalSettled = metrics.totalSettled;
        totalTradingVolume = metrics.totalTradingVolume;
      }
    } catch {
      indexerStatus = "ONCHAIN_EVENT_INDEX_UNAVAILABLE";
    }
  } else if (!selectedIndexerEnabled && !isLegacyDefaultChain) {
    indexerStatus = "CHAIN_INDEXER_NOT_CONFIGURED";
  } else if (selectedIndexerEnabled && managerAddress && isAddress(managerAddress) && configuredChainId === parsedChainId) {
    indexerStatus = "INDEXER_DISABLED";
  }

  return res.status(200).json({
    chainId: parsedChainId,
    totalUsers,
    tradingVolume24h,
    totalMarkets,
    totalSettled,
    totalTradingVolume,
    lastIndexedBlock,
    dataStatus: {
      totalUsers: indexerStatus,
      tradingVolume24h: indexerStatus,
      totalMarkets: totalMarketsStatus,
      totalSettled: indexerStatus,
      totalTradingVolume: indexerStatus,
    },
  });
});

export default statsRouter;
