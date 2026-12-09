import type { EvmChainConfig } from "../config/chainRegistry.js";
import type { NetworkProfile } from "../config/network.js";

export type MarketPublicationChainContext = {
  chainId: number;
  managerAddress: string;
  rpcUrls: readonly string[];
  explorerUrl: string;
  source: "legacy" | "registry";
};

/**
 * Resolve publication verification against server-owned chain configuration.
 * Omitting chainId preserves the existing single-network route for current users.
 * Explicit selection is mainnet-only and never accepts browser-supplied RPC or contract addresses.
 */
export function resolveMarketPublicationChain(input: {
  requestedChainId?: unknown;
  network: NetworkProfile;
  legacyManager?: string;
  legacyRpcUrl: string;
  legacyExplorerUrl: string;
  chains: readonly EvmChainConfig[];
}): MarketPublicationChainContext | undefined {
  if (input.requestedChainId === undefined || input.requestedChainId === null) {
    const manager = input.legacyManager?.trim() ?? "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(manager)) return undefined;
    return {
      chainId: input.network.chainId,
      managerAddress: manager,
      rpcUrls: [input.legacyRpcUrl],
      explorerUrl: input.legacyExplorerUrl,
      source: "legacy",
    };
  }

  const raw = input.requestedChainId;
  const chainId = typeof raw === "number"
    ? raw
    : typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return undefined;

  // The current deployment's own chain is already server-configured by NETWORK and
  // legacyManager. Accept it even when the browser explicitly sends chainId (the
  // frontend always does). This is essential for testnet V5 deployments, which are
  // intentionally not part of the mainnet-only multi-EVM registry.
  if (chainId === input.network.chainId) {
    const manager = input.legacyManager?.trim() ?? "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(manager)) return undefined;
    return {
      chainId,
      managerAddress: manager,
      rpcUrls: [input.legacyRpcUrl],
      explorerUrl: input.legacyExplorerUrl,
      source: "legacy",
    };
  }

  const chain = input.chains.find((item) =>
    item.chainId === chainId && item.enabled && item.environment === "mainnet"
  );
  if (!chain) return undefined;

  const manager = chain.contracts.marketManager;
  if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager)) return undefined;

  return {
    chainId,
    managerAddress: manager,
    rpcUrls: chain.rpcUrls,
    explorerUrl: chain.explorerUrl,
    source: "registry",
  };
}
