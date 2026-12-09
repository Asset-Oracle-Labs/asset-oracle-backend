/** Set only after the new, reviewed testnet contract has been deployed and verified. */
const newContractVerified = process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED === "true";
export const CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS = newContractVerified
  ? process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim() ?? ""
  : "";

export const ASSET_CHAIN_TESTNET_ID = 42421;
export const ASSET_CHAIN_TESTNET_RPC_URL = "https://enugu-rpc.assetchain.org";


