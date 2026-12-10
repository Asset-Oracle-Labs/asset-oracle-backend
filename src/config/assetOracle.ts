import { NETWORK } from "./network.js";

/**
 * The active manager is deployment configuration, not a source-code constant.
 * Testnet, mainnet and custom-chain services must all use the address supplied
 * by their own hosting environment. The explicit verification flag prevents
 * an unverified deployment from becoming the backend's active contract.
 */
const newContractVerified = process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED === "true";
const configuredManager = process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim() ?? "";

export const CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS =
  newContractVerified ? configuredManager : "";

export const ASSET_CHAIN_TESTNET_ID = 42421;
export const ASSET_CHAIN_TESTNET_RPC_URL = "https://enugu-rpc.assetchain.org";
