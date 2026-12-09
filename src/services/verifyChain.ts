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

  if (network.name === "testnet") {
    const values = [readChainId(input.query), readChainId(input.body), input.header]
      .filter((value): value is string | number => value !== undefined && value !== null);
    const parsed = values.map((value) => {
      if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
      if (!/^[1-9]\d*$/.test(value.trim())) return null;
      const id = Number(value);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    });
    if (parsed.some((value) => value === null)) throw new Error("Invalid chainId for the configured testnet.");
    const unique = [...new Set(parsed as number[])];
    if (unique.length > 1) throw new Error("Conflicting chainId values were supplied. Use the same chainId in every location.");
    const chainId = unique[0] ?? network.chainId;
    if (chainId !== network.chainId) throw new Error("Only the configured testnet chain is available in this deployment.");
    const chain = chains.find((item) => item.enabled && item.chainId === chainId && item.environment === "testnet");
    if (!chain) throw new Error("The configured testnet Verify pilot chain is not available in the chain registry.");
    return { chain, chainId, source: unique.length ? "request" : "default" };
  }

  return resolveRequestChain(input, chains);
}

function readChainId(container: unknown): unknown {
  if (!container || typeof container !== "object" || Array.isArray(container)) return undefined;
  return (container as Record<string, unknown>).chainId;
}
