import { EVM_CHAINS, type EvmChainConfig } from "../config/chainRegistry.js";
import { NETWORK, type NetworkProfile } from "../config/network.js";
import { resolveRequestChain, type RequestChainInput, type RequestChainContext } from "../config/requestChain.js";

export type ValidatorEvidenceChainContext = RequestChainContext;

/** Resolve validator-evidence chain selection; preserve the existing testnet deployment default. */
export function resolveValidatorEvidenceChain(
  input: RequestChainInput,
  chains: readonly EvmChainConfig[] = EVM_CHAINS,
  network: Pick<NetworkProfile, "name" | "chainId"> = NETWORK,
): ValidatorEvidenceChainContext {
  const selected = [
    readChainId(input.query),
    readChainId(input.body),
    input.header,
  ].some((value) => value !== undefined && value !== null);

  if (!selected && network.name === "testnet") {
    const chain = chains.find((item) => item.enabled && item.environment === "testnet" && item.chainId === network.chainId);
    if (!chain) throw new Error("The configured testnet validator-evidence chain is not available in the chain registry.");
    return { chain, chainId: chain.chainId, source: "default" };
  }
  return resolveRequestChain(input, chains);
}

function readChainId(container: unknown): unknown {
  if (!container || typeof container !== "object" || Array.isArray(container)) return undefined;
  return (container as Record<string, unknown>).chainId;
}
