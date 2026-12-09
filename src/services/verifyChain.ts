import { EVM_CHAINS, type EvmChainConfig } from "../config/chainRegistry.js";
import { NETWORK, type NetworkProfile } from "../config/network.js";
import { resolveRequestChain, type RequestChainInput, type RequestChainContext } from "../config/requestChain.js";

export type VerifyChainContext = RequestChainContext;

/**
 * Verify retains its testnet pilot default, while mainnet requests use the same strict EVM allowlist
 * and conflict checks as the rest of the request-scoped chain APIs.
 */
export function resolveVerifyChain(
  input: RequestChainInput,
  chains: readonly EvmChainConfig[] = EVM_CHAINS,
  network: Pick<NetworkProfile, "name" | "chainId"> = NETWORK,
): VerifyChainContext {
  const hasExplicitSelection = [
    readChainId(input.query),
    readChainId(input.body),
    input.header,
  ].some((value) => value !== undefined && value !== null);

  if (!hasExplicitSelection && network.name === "testnet") {
    const chain = chains.find((item) => item.enabled && item.chainId === network.chainId && item.environment === "testnet");
    if (!chain) throw new Error("The configured testnet Verify pilot chain is not available in the chain registry.");
    return { chain, chainId: chain.chainId, source: "default" };
  }

  return resolveRequestChain(input, chains);
}

function readChainId(container: unknown): unknown {
  if (!container || typeof container !== "object" || Array.isArray(container)) return undefined;
  return (container as Record<string, unknown>).chainId;
}
