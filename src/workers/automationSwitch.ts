import type { NetworkName } from "../config/network.js";

/**
 * Master switch for every bot job and every transaction the bot sends.
 * - BOT_ENABLED=false stops everything (an emergency stop that needs no code change).
 * - BOT_ENABLED=true allows it.
 * - Not set: allowed on testnet, stopped on mainnet. Mainnet must opt in on purpose.
 */
export function botAutomationEnabled(env: NodeJS.ProcessEnv, network: NetworkName): boolean {
  const value = env.BOT_ENABLED?.trim().toLowerCase();
  if (value === "false" || value === "0" || value === "off") return false;
  if (value === "true" || value === "1" || value === "on") return true;
  return network === "testnet";
}

export function botAutomationStatus(env: NodeJS.ProcessEnv, network: NetworkName): string {
  if (botAutomationEnabled(env, network)) return "Bot automation is on.";
  return network === "mainnet" && !env.BOT_ENABLED?.trim()
    ? "Bot automation is off: on mainnet set BOT_ENABLED=true to turn it on."
    : "Bot automation is off (BOT_ENABLED=false).";
}
