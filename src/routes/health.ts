import { Router } from "express";
import { checkDatabaseConnection, database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { createEvmPublicClient, getDefaultEvmChain, getEnabledEvmChains, getEvmChain, publicEvmChain, verifyEvmChainRpc } from "../config/chainRegistry.js";
import { startupState } from "../services/startupState.js";
import { getPublicStatus } from "../services/publicStatus.js";
import { onchainIndexerProblem } from "../services/onchainStatsIndexer.js";

/** An event indexer whose cursor has not moved or been confirmed for this long is behind. */
const INDEXER_STALLED_AFTER_MS = 10 * 60_000;

const healthRouter = Router();

healthRouter.get("/", (_req, res) => {
  const startup = startupState();
  res.status(200).json({
    status: startup.ready ? "healthy" : "starting",
    service: "asset-oracle-backend",
    network: NETWORK.name,
    ready: startup.ready,
    ...(startup.ready ? {} : { problem: startup.problem ?? "Start-up is still running.", attempts: startup.attempts }),
    timestamp: new Date().toISOString(),
  });
});

healthRouter.get("/chains", (_req, res) => {
  const chains = getEnabledEvmChains();
  res.set("Cache-Control", "public, max-age=60");
  res.status(200).json({ defaultChainId: getDefaultEvmChain().chainId, chains: chains.map(publicEvmChain) });
});

healthRouter.get("/chains/:chainId/rpc", async (req, res) => {
  const chainId = Number(req.params.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !getEnabledEvmChains().some((chain) => chain.chainId === chainId)) {
    return res.status(404).json({ status: "unknown", error: "Chain is not configured or enabled." });
  }
  try {
    await verifyEvmChainRpc(chainId);
    return res.status(200).json({ status: "healthy", chainId, checkedAt: new Date().toISOString() });
  } catch {
    return res.status(503).json({ status: "unavailable", chainId, checkedAt: new Date().toISOString() });
  }
});

/**
 * Read-only mainnet readiness. This checks the RPC, configured market manager,
 * USDT token bytecode, and the market-event indexer cursor for this exact manager.
 * It does not start workers, mutate the database, or submit transactions.
 */
healthRouter.get("/chains/:chainId/readiness", async (req, res) => {
  const chainId = Number(req.params.chainId);
  const chain = getEvmChain(chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !chain || chain.environment !== "mainnet") {
    return res.status(404).json({ status: "unknown", error: "Mainnet chain is not configured or enabled." });
  }

  const checks: Record<string, {
    status: "healthy" | "missing" | "unavailable";
    address?: string;
    lastIndexedBlock?: string;
    /** Event indexer only: "stalled" when it has not moved for 10 minutes. It does not change readiness, because the
     * contracts are still usable; it shows that this chain's stats and points are behind. */
    indexing?: "current" | "stalled";
    updatedAt?: string;
    problem?: string;
  }> = {};
  let client: ReturnType<typeof createEvmPublicClient> | undefined;
  try {
    await verifyEvmChainRpc(chainId);
    client = createEvmPublicClient(chainId);
    checks.rpc = { status: "healthy" };
  } catch {
    checks.rpc = { status: "unavailable" };
  }

  const manager = chain.contracts.marketManager;
  if (!manager) checks.marketManager = { status: "missing" };
  else if (!client) checks.marketManager = { status: "unavailable", address: manager };
  else {
    try {
      const code = await client.getCode({ address: manager });
      checks.marketManager = code && code !== "0x"
        ? { status: "healthy", address: manager }
        : { status: "missing", address: manager };
    } catch {
      checks.marketManager = { status: "unavailable", address: manager };
    }
  }

  const usdt = chain.tokens.USDT;
  if (!usdt) checks.usdt = { status: "missing" };
  else if (!client) checks.usdt = { status: "unavailable", address: usdt.address };
  else {
    try {
      const code = await client.getCode({ address: usdt.address });
      checks.usdt = code && code !== "0x"
        ? { status: "healthy", address: usdt.address }
        : { status: "missing", address: usdt.address };
    } catch {
      checks.usdt = { status: "unavailable", address: usdt.address };
    }
  }

  if (!manager) checks.marketEventIndexer = { status: "missing" };
  else {
    try {
      const cursor = await database.query<{ last_scanned_block: string; updated_at: Date }>(
        "SELECT last_scanned_block::text, updated_at FROM onchain_stats_cursors WHERE chain_id = $1 AND lower(manager_address) = lower($2)",
        [chainId, manager],
      );
      const row = cursor.rows[0];
      const problem = onchainIndexerProblem(chainId);
      checks.marketEventIndexer = row
        ? {
          status: "healthy",
          lastIndexedBlock: row.last_scanned_block,
          updatedAt: new Date(row.updated_at).toISOString(),
          indexing: Date.now() - new Date(row.updated_at).getTime() > INDEXER_STALLED_AFTER_MS ? "stalled" : "current",
          ...(problem ? { problem: problem.message } : {}),
        }
        : { status: "missing" };
    } catch {
      checks.marketEventIndexer = { status: "unavailable" };
    }
  }

  const ready = Object.values(checks).every((check) => check.status === "healthy");
  res.set("Cache-Control", "no-store");
  return res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "incomplete",
    chainId,
    chain: chain.name,
    checks,
    checkedAt: new Date().toISOString(),
  });
});

healthRouter.get("/status", async (_req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=30");
    return res.status(200).json(await getPublicStatus());
  } catch {
    return res.status(200).json({ network: NETWORK.label, checkedAt: new Date().toISOString(), server: { ok: true, database: false }, bot: { ok: null, jobs: [] }, chain: {} });
  }
});

healthRouter.get("/database", async (_req, res) => {
  try {
    await checkDatabaseConnection();
    res.status(200).json({ status: "healthy", database: "connected", timestamp: new Date().toISOString() });
  } catch {
    res.status(503).json({ status: "unhealthy", database: "disconnected", timestamp: new Date().toISOString() });
  }
});

export default healthRouter;
