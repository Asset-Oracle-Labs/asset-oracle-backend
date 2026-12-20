import type { NetworkName } from "./network.js";

/**
 * The bots' names (owner, 20 Dec 2026): Zada runs testnet and Dayan runs mainnet, the names the two Telegram bots
 * already carry. The bot uses its name in its admin alerts and logs instead of "Bot (testnet)". It comes from the
 * network, so no setting is needed.
 */
export const BOT_NAMES: Readonly<Record<NetworkName, string>> = {
  testnet: "Zada",
  mainnet: "Dayan",
};

/** The bot's name for a network; an unknown network falls back to "Bot (network)". */
export function botName(network: string): string {
  return (BOT_NAMES as Record<string, string>)[network] ?? `Bot (${network})`;
}
