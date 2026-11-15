import { createPublicClient, getAddress, http, type PublicClient } from "viem";
import { NETWORK, getRpcUrl, type NetworkProfile } from "../config/network.js";

const decimalsAbi = [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] }] as const;

let loadedDecimals: number | null = NETWORK.feeToken.decimals;

/** Decimals of this deployment's fee token, or null until read on-chain (mainnet). */
export function getFeeTokenDecimals(): number | null {
  return loadedDecimals;
}

/**
 * Reads the fee token's decimals on-chain and caches them for this process.
 * Fails closed if the RPC is on the wrong chain, the token has no code, or the
 * on-chain value contradicts a decimals value pinned in the network profile.
 */
export async function loadFeeTokenDecimals(
  profile: NetworkProfile = NETWORK,
  clientOverride?: PublicClient,
): Promise<number> {
  const client = clientOverride ?? createPublicClient({ transport: http(getRpcUrl(process.env, profile)) });
  const chainId = await client.getChainId();
  if (chainId !== profile.chainId) {
    throw new Error(`Fee token RPC reports chain ${chainId}; expected ${profile.label} (${profile.chainId}).`);
  }
  const address = getAddress(profile.feeToken.address);
  const code = await client.getCode({ address });
  if (!code || code === "0x") throw new Error(`${profile.feeToken.symbol} has no deployed contract code at ${address}.`);
  const decimals = Number(await client.readContract({ address, abi: decimalsAbi, functionName: "decimals" }));
  if (profile.feeToken.decimals !== null && decimals !== profile.feeToken.decimals) {
    throw new Error(`On-chain ${profile.feeToken.symbol} decimals (${decimals}) do not match the pinned value (${profile.feeToken.decimals}).`);
  }
  if (profile === NETWORK) loadedDecimals = decimals;
  return decimals;
}
