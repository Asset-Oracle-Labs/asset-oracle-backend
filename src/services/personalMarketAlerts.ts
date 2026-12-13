import type { Address } from "viem";
import { linkedChats, sendPersonalAlertOnce, telegramAlertsAvailable } from "./telegramLinks.js";
import { personalAlertText, type MarketEvent } from "./personalAlertText.js";

export { personalAlertText, type MarketEvent };

/**
 * Personal Telegram alerts for people who staked in a market and connected Telegram.
 * Sent by the lifecycle bot after it closes, finalises or marks a market refundable.
 * Each person gets each alert once. Never throws: alerts must not affect settlement.
 */

const MAX_PARTICIPANTS = 1000;

const abi = [
  { type: "function", name: "participantCountByMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getParticipantAt", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }, { name: "index", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "positions", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }, { name: "user", type: "address" }], outputs: [{ name: "yes", type: "uint256" }, { name: "no", type: "uint256" }, { name: "claimed", type: "bool" }] },
] as const;

// The clients come from the lifecycle worker; typed loosely because viem's client generics are very specific.
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function notifyStakers(publicClient: any, manager: Address, events: MarketEvent[], siteUrl: string, keyPrefix = "", token?: { decimals: number; symbol: string }): Promise<number> {
/* eslint-enable @typescript-eslint/no-explicit-any */
  if (!telegramAlertsAvailable() || events.length === 0) return 0;
  let sent = 0;
  for (const event of events) {
    try {
      const count = Number(await publicClient.readContract({ address: manager, abi, functionName: "participantCountByMarket", args: [BigInt(event.marketId)] }));
      if (count === 0) continue;
      const participants: string[] = [];
      for (let index = 0; index < Math.min(count, MAX_PARTICIPANTS); index++) {
        participants.push(String(await publicClient.readContract({ address: manager, abi, functionName: "getParticipantAt", args: [BigInt(event.marketId), BigInt(index)] })).toLowerCase());
      }
      const chats = await linkedChats(participants);
      for (const [wallet, chatId] of chats) {
        const position = await publicClient.readContract({ address: manager, abi, functionName: "positions", args: [BigInt(event.marketId), wallet as Address] }) as readonly [bigint, bigint, boolean];
        const text = personalAlertText(event, { yes: position[0], no: position[1] }, siteUrl, token);
        if (text && await sendPersonalAlertOnce(`${keyPrefix}${event.kind}:${manager.toLowerCase()}:${event.marketId}:${wallet}`, chatId, text)) sent++;
      }
    } catch (error) {
      console.warn(`Personal alerts for market ${event.marketId} were skipped:`, error instanceof Error ? error.message.slice(0, 120) : "unknown error");
    }
  }
  return sent;
}
