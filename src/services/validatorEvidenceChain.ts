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
