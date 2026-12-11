import { Router } from "express";
import { checkDatabaseConnection, database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { createEvmPublicClient, getDefaultEvmChain, getEnabledEvmChains, getEvmChain, publicEvmChain, verifyEvmChainRpc } from "../config/chainRegistry.js";
import { startupState } from "../services/startupState.js";
import { getPublicStatus } from "../services/publicStatus.js";

const healthRouter = Router();

// Always 200 while the process runs (so the host does not restart it); "starting" names what is still failing.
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

/**
 * Public, read-only network catalogue for the single-site multi-chain frontend.
 * RPC URLs are intentionally omitted: server-side providers may contain credentials.
 * This endpoint advertises configured chains; it does not imply that every product
 * feature has completed its chain-specific migration or that contracts are deployed.
 */
healthRouter.get("/chains", (_req, res) => {
  const chains = getEnabledEvmChains();
  res.set("Cache-Control", "public, max-age=60");
  res.status(200).json({
    defaultChainId: getDefaultEvmChain().chainId,
    chains: chains.map(publicEvmChain),
  });
});

/** Check one allowlisted chain independently; a secondary RPC outage does not take down the API. */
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
 * Read-only readiness check for a configured mainnet. Unlike /rpc, this verifies
 * the configured market manager and USDT bytecode and reports event-indexer cursor
 * availability without starting workers or changing database state.
 */
healthRouter.get("/chains/:chainId/readiness", async (req, res) => {
  const chainId = Number(req.params.chainId);
  const chain = getEvmChain(chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !chain || chain.environment !== "mainnet") {
    return res.status(404).json({ status: "unknown", error: "Mainnet chain is not configured or enabled." });
  }

  const checks: Record<string, { status: "healthy" | "missing" | "unavailable"; address?: string }> = {};
  try {
    await verifyEvmChainRpc(chainId);
    checks.rpc = { status: "healthy" };
  } catch {
    checks.rpc = { status: "unavailable" };
  }

  const client = createEvmPublicClient(chainId);
  const manager = chain.contracts.marketManager;
  if (!manager) checks.marketManager = { status: "missing" };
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

  try {
    const cursor = await database.query<{ last_indexed_block: string; updated_at: Date }>(
      "SELECT last_indexed_block::text, updated_at FROM asset_chain_indexer_cursors WHERE chain_id = $1",
      [chainId],
    );
    checks.eventIndexer = cursor.rows[0]
      ? { status: "healthy" }
      : { status: "missing" };
  } catch {
    checks.eventIndexer = { status: "unavailable" };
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

// Milestone 4 public status page: server, bot jobs, last settlement and last validator vote (safe facts only).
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

    res.status(200).json({
      status: "healthy",
      database: "connected",
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({
      status: "unhealthy",
      database: "disconnected",
      timestamp: new Date().toISOString(),
    });
  }
});

export default healthRouter;
