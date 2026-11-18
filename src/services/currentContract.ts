import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";

/**
 * SQL condition that keeps proposals not yet published, or published on the current market
 * contract, and hides anything published on an older contract. Used by the owner, market creator
 * and evidence dashboards, so a redeploy starts them fresh without deleting any data.
 * The address is checked to be a plain hex address before it is placed in the SQL.
 */
export function currentContractCondition(alias = ""): string {
  const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim().toLowerCase() ?? "";
  if (!/^0x[0-9a-f]{40}$/.test(manager)) return "TRUE";
  const column = `${alias ? `${alias}.` : ""}onchain_manager_address`;
  return `(${column} IS NULL OR lower(${column}) = '${manager}')`;
}
