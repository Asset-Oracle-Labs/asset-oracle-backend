import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";

/**
 * SQL condition for the owner, market creator and evidence dashboards, so a contract redeploy
 * starts them fresh without deleting any data. It keeps:
 * - proposals published on the current market contract;
 * - proposals not published anywhere that can still be acted on: waiting for review or for
 *   changes, or approved with a closing time still in the future (the bot can still publish them).
 * It hides proposals published on an older contract, and old approved or rejected proposals whose
 * closing time has passed without being published (they can never be published now).
 * The lifecycle bot passes includeStale, so it can still announce approved proposals that expired.
 * The address is checked to be a plain hex address before it is placed in the SQL.
 */
export function currentContractCondition(alias = "", options: { includeStale?: boolean } = {}): string {
  const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim().toLowerCase() ?? "";
  if (!/^0x[0-9a-f]{40}$/.test(manager)) return "TRUE";
  const prefix = alias ? `${alias}.` : "";
  const column = `${prefix}onchain_manager_address`;
  // The lifecycle bot still sees every unpublished proposal, so it can announce ones that expired.
  if (options.includeStale) return `(${column} IS NULL OR lower(${column}) = '${manager}')`;
  return `(lower(${column}) = '${manager}' OR (${column} IS NULL AND (${prefix}status IN ('PENDING_APPROVAL', 'CHANGES_REQUESTED') OR ${prefix}"closesAt" > NOW())))`;
}

/**
 * Market numbers restart at 1 on every new market contract, so a number alone can match an old contract's market.
 * The SQL condition and value that pick the right contract: the one the caller names (the app sends the contract it
 * reads), otherwise the current contract, otherwise none (newest proposal wins through the ORDER BY).
 */
export function managerScope(requested: unknown, current: string | undefined, parameterIndex: number): { sql: string; values: string[] } {
  const pick = [requested, current].find((value): value is string => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value.trim()));
  return pick ? { sql: ` AND lower(onchain_manager_address) = lower($${parameterIndex})`, values: [pick.trim()] } : { sql: "", values: [] };
}
