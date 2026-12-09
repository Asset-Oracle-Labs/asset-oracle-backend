import { NETWORK } from "./network.js";

/** The user-confirmed live Enugu testnet Markets V3 manager. */
export const TESTNET_MARKET_MANAGER_ADDRESS = "0x6647685320a72415a0dd101c6e80B28854c445f9";

/**
 * Event consumers (points and referrals) must follow the same manager used by the
 * live testnet app. Mainnet/custom deployments retain the explicit verification gate.
 */
const newContractVerified = process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED === "true";
export const CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS = NETWORK.name === "testnet"
  ? TESTNET_MARKET_MANAGER_ADDRESS
  : newContractVerified
    ? process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim() ?? ""
    : "";

export const ASSET_CHAIN_TESTNET_ID = 42421;
export const ASSET_CHAIN_TESTNET_RPC_URL = "https://enugu-rpc.assetchain.org";
