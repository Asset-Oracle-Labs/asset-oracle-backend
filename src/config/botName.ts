import type { NetworkName } from "./network.js";

/**
 * The bots' names (owner, 20 Dec 2026): Ifá runs testnet and Òrúnmìlà runs mainnet, after the Yoruba oracle and its
 * deity of wisdom. The bot uses its name in its admin alerts and logs instead of "Bot (testnet)". It comes from the
 * network, so no setting is needed. Written with \u escapes so the accents are always the single (NFC) characters.
 */
export const BOT_NAMES: Readonly<Record<NetworkName, string>> = {
  testnet: "If\u00e1",
  mainnet: "\u00d2r\u00fanm\u00ecl\u00e0",
};

/** The bot's name for a network; an unknown network falls back to "Bot (network)". */
export function botName(network: string): string {
  return (BOT_NAMES as Record<string, string>)[network] ?? `Bot (${network})`;
}
