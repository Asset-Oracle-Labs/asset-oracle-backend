import { NETWORK } from "../config/network.js";

/**
 * Testnet and mainnet can share one Telegram bot and the same groups, so every message starts with the network it
 * comes from. TELEGRAM_NETWORK_LABEL=off removes the line (for a setup with a separate bot per network).
 */
export function networkLabel(network: "testnet" | "mainnet" = NETWORK.name): string {
  return network === "testnet" ? "🧪 TESTNET" : "🟢 MAINNET";
}

export function withNetworkLabel(
  text: string,
  html: boolean,
  network: "testnet" | "mainnet" = NETWORK.name,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.TELEGRAM_NETWORK_LABEL?.trim().toLowerCase() === "off") return text;
  const label = networkLabel(network);
  if (text.startsWith(label) || text.startsWith(`<b>${label}</b>`)) return text;
  return html ? `<b>${label}</b>\n${text}` : `${label}\n${text}`;
}
