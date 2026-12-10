import { Router } from "express";
import { createPublicClient, http, isAddress } from "viem";
import { z } from "zod";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { createEvmPublicClient, getEnabledEvmChains, publicEvmChain, verifyEvmChainRpc } from "../config/chainRegistry.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";

const router = Router();
router.use(createRateLimiter({
  windowMs: 60_000,
  max: 10,
  message: "Chain administration limit reached. Wait before trying again.",
}));

const requestSchema = z.object({
  address: z.string().refine(isAddress, "Invalid wallet address"),
});

async function authorize(req: import("express").Request, res: import("express").Response, address: string): Promise<boolean> {
  if (!await verifyWalletSession(bearerToken(req.header("authorization")), address)) {
    res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return false;
  }
  if (!isAdminWallet(address)) {
    res.status(403).json({ error: "Only the configured owner wallet can access chain administration." });
    return false;
  }
  return true;
}

/**
 * Read-only mainnet diagnostics for the backend admin.
 * Chain configuration remains controlled by reviewed server-side EVM_CHAINS_JSON;
 * this endpoint never accepts RPC URLs, contract addresses or secrets from a browser.
 */
router.post("/diagnostics", async (req, res) => {
  const parsed = requestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "A valid admin wallet address is required." });
  if (!await authorize(req, res, parsed.data.address)) return;

  // The registry is for additional EVM mainnets. Always include this service's
  // own Asset Chain deployment separately: the active manager comes from the
  // service's verified environment configuration, not the registry's optional
  // contracts map (which is empty in the legacy single-chain profile).
  const activeManager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS;
  const activeChain = {
    key: NETWORK.name === "testnet" ? "asset-chain-testnet" : "asset-chain",
    chainId: NETWORK.chainId,
    name: NETWORK.chainName,
    environment: NETWORK.name,
    explorerUrl: NETWORK.explorerUrl,
    nativeCurrency: { name: NETWORK.nativeSymbol, symbol: NETWORK.nativeSymbol, decimals: 18 },
    confirmations: 2,
    contracts: {
      ...(activeManager ? { marketManager: activeManager } : {}),
      [NETWORK.feeToken.symbol]: NETWORK.feeToken.address,
    },
    tokens: { [NETWORK.feeToken.symbol]: { symbol: NETWORK.feeToken.symbol, address: NETWORK.feeToken.address, decimals: NETWORK.feeToken.decimals } },
    deploymentBlocks: {},
    enabled: true,
    default: true,
  };
  const configuredChains = [
    activeChain,
    ...getEnabledEvmChains().filter((chain) => chain.chainId !== NETWORK.chainId).map((chain) => ({
      ...publicEvmChain(chain),
      contracts: { ...chain.contracts, ...chain.contracts },
    })),
  ];

  const chains = await Promise.all(configuredChains.map(async (chain) => {
    const checkedAt = new Date().toISOString();
    let rpc: { status: "healthy" | "unavailable"; actualChainId?: number; error?: string } = { status: "unavailable" };
    const contracts: Record<string, { address: string; status: "deployed" | "missing-code" | "not-checked" }> = {};
    try {
      const isActiveAssetChain = chain.chainId === NETWORK.chainId;
      if (isActiveAssetChain) {
        const client = createPublicClient({ transport: http(getRpcUrl()) });
        const actualChainId = await client.getChainId();
        if (actualChainId !== NETWORK.chainId) throw new Error(`RPC mismatch: expected chain ${NETWORK.chainId}, received ${actualChainId}.`);
        rpc = { status: "healthy", actualChainId };
        for (const [name, address] of Object.entries(chain.contracts)) {
          try {
            const bytecode = await client.getBytecode({ address: address as `0x${string}` });
            contracts[name] = { address, status: bytecode && bytecode !== "0x" ? "deployed" : "missing-code" };
          } catch {
            contracts[name] = { address, status: "not-checked" };
          }
        }
      } else {
        await verifyEvmChainRpc(chain.chainId);
        rpc = { status: "healthy", actualChainId: chain.chainId };
        const client = createEvmPublicClient(chain.chainId);
        for (const [name, address] of Object.entries(chain.contracts)) {
          try {
            const bytecode = await client.getBytecode({ address: address as `0x${string}` });
            contracts[name] = { address, status: bytecode && bytecode !== "0x" ? "deployed" : "missing-code" };
          } catch {
            contracts[name] = { address, status: "not-checked" };
          }
        }
      }
    } catch (error) {
      rpc = {
        status: "unavailable",
        error: error instanceof Error ? error.message.slice(0, 240) : "RPC validation failed.",
      };
    }
    const managerConfigured = Boolean(chain.contracts.marketManager);
    const managerDeployed = contracts.marketManager?.status === "deployed";
    const hasConfiguredToken = Object.keys(chain.tokens).length > 0;
    return {
      ...chain,
      checkedAt,
      rpc,
      contracts,
      readiness: {
        configuration: managerConfigured && hasConfiguredToken,
        marketManager: managerDeployed,
        minimumChecksPassed: rpc.status === "healthy" && managerDeployed && hasConfiguredToken,
      },
    };
  }));

  return res.status(200).json({
    checkedAt: new Date().toISOString(),
    mode: "read-only",
    chains,
  });
});

export default router;
