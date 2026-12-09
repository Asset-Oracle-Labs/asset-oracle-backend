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
    // Resolve the deployment's own testnet profile even when the optional
    // multi-chain registry contains mainnet entries only.
    return resolveRequestChain({ ...input, header: network.chainId }, chains, network);
  }

  return resolveRequestChain(input, chains, network);
}

function readChainId(container: unknown): unknown {
  if (!container || typeof container !== "object" || Array.isArray(container)) return undefined;
  return (container as Record<string, unknown>).chainId;
}
