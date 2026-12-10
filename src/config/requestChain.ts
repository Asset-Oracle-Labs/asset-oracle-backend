import type { Request, RequestHandler } from "express";
import { EVM_CHAINS, type EvmChainConfig } from "./chainRegistry.js";
import { NETWORK, getRpcUrl, type NetworkProfile } from "./network.js";

export type RequestChainContext = {
  chain: EvmChainConfig;
  chainId: number;
  source: "request" | "default";
};

export type RequestChainInput = {
  query?: unknown;
  body?: unknown;
  header?: unknown;
};

/**
 * Resolve a requested chain only from the server-side allowlist.
 * A missing chainId uses the configured default; conflicting or malformed
 * values fail closed. Mainnet registry entries and this deployment's own network profile are allowed.
 */
export function resolveRequestChain(
  input: RequestChainInput,
  chains: readonly EvmChainConfig[] = EVM_CHAINS,
  network: Pick<NetworkProfile, "name" | "chainId"> = NETWORK,
): RequestChainContext {
  const values = [
    readValue(input.query, "chainId"),
    readValue(input.body, "chainId"),
    input.header,
  ].filter((value): value is string | number => value !== undefined && value !== null);

  const parsed = values.map(parseChainId);
  if (parsed.some((value) => value === null)) {
    throw new Error("Invalid chainId. Provide a positive integer from the supported mainnet chain list.");
  }
  const unique = [...new Set(parsed as number[])];
  if (unique.length > 1) {
    throw new Error("Conflicting chainId values were supplied. Use the same chainId in every location.");
  }

  const enabledMainnets = chains.filter((chain) => chain.enabled && chain.environment === "mainnet");
  // Permit only the network this backend deployment is configured to serve.
  // This keeps testnet available even when EVM_CHAINS_JSON lists mainnets only.
  const deploymentChain: EvmChainConfig = {
    key: NETWORK.customChain ? "deployment-" + network.chainId : network.name === "testnet" ? "asset-chain-testnet" : "asset-chain",
    chainId: network.chainId,
    name: NETWORK.chainName,
    environment: network.name,
    rpcUrls: [getRpcUrl()],
    explorerUrl: NETWORK.explorerUrl,
    nativeCurrency: { name: NETWORK.nativeSymbol, symbol: NETWORK.nativeSymbol, decimals: 18 },
    confirmations: 3, enabled: true, default: true, contracts: {},
    tokens: { [NETWORK.feeToken.symbol]: { symbol: NETWORK.feeToken.symbol, address: NETWORK.feeToken.address, decimals: NETWORK.feeToken.decimals } },
    deploymentBlocks: {},
  };
  const allowedChains = network.name === "testnet" ? [...enabledMainnets, deploymentChain] : enabledMainnets;
  const defaultChain = enabledMainnets.find((chain) => chain.default);
  // A testnet deployment must remain usable when the registry contains mainnets only.
  // In that case, requests without an explicit chain stay on the deployment testnet;
  // an explicit mainnet chainId can still select an enabled registry entry.
  const deploymentDefault = network.name === "testnet" ? deploymentChain : undefined;
  const chainId = unique[0] ?? defaultChain?.chainId ?? deploymentDefault?.chainId;
  if (chainId === undefined) throw new Error("No enabled default mainnet chain is configured.");
  const chain = allowedChains.find((item) => item.chainId === chainId);
  if (!chain) throw new Error("Unsupported or disabled mainnet chainId " + chainId + ".");

  return { chain, chainId, source: unique.length ? "request" : "default" };
}

function readValue(container: unknown, key: string): unknown {
  if (!container || typeof container !== "object" || Array.isArray(container)) return undefined;
  return (container as Record<string, unknown>)[key];
}

function parseChainId(value: string | number): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (!/^[1-9]\d*$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Express middleware for routes that have opted into request-scoped chain context. */
export const requestChainContext: RequestHandler = (req: Request, res, next) => {
  try {
    const context = resolveRequestChain({
      query: req.query,
      body: req.body,
      header: req.header("x-chain-id"),
    });
    res.locals.chain = context;
    return next();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid chain selection.";
    const status = message.startsWith("No enabled default") ? 503 : 400;
    return res.status(status).json({ error: message, code: "INVALID_CHAIN_SELECTION" });
  }
};
