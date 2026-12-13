import { NETWORK } from "../config/network.js";

/**
 * Testnet and mainnet can post to the same groups (with one bot or a bot each), so every message starts with the
 * network it comes from. TELEGRAM_NETWORK_LABEL=off removes the line; use it only where a network has groups of its own.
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

/**
 * Private chats (owner, 13 Dec 2026): mainnet has its own bot, so its messages to people carry no network line. Testnet
 * messages keep 🧪 TESTNET so nobody mistakes test money for real money.
 */
export function withPrivateChatLabel(text: string, network: "testnet" | "mainnet" = NETWORK.name, env: NodeJS.ProcessEnv = process.env): string {
  return network === "mainnet" ? text : withNetworkLabel(text, true, network, env);
}
