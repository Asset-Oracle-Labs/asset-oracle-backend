import type { Address } from "viem";
import { linkedChats, sendPersonalAlertOnce, telegramAlertsAvailable } from "./telegramLinks.js";

/**
 * Personal Telegram alerts for people who staked in a market and connected Telegram.
 * Sent by the lifecycle bot after it closes, finalises or marks a market refundable.
 * Each person gets each alert once. Never throws: alerts must not affect settlement.
 */

export type MarketEvent = { marketId: string; question: string; kind: "closed" | "finalized" | "refundable"; outcome?: number };

const OUTCOME = { YES: 1, NO: 2, INVALID: 3 } as const;
const MAX_PARTICIPANTS = 1000;

const abi = [
  { type: "function", name: "participantCountByMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getParticipantAt", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }, { name: "index", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "positions", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }, { name: "user", type: "address" }], outputs: [{ name: "yes", type: "uint256" }, { name: "no", type: "uint256" }, { name: "claimed", type: "bool" }] },
] as const;

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The message for one person. Pure, so it can be tested. */
export function personalAlertText(event: MarketEvent, position: { yes: bigint; no: bigint }, siteUrl: string): string | null {
  const q = `“${escapeHtml(event.question)}”`;
  const link = `${siteUrl}/markets/${event.marketId}`;
  if (event.kind === "closed") {
    return `🔒 Market #${event.marketId} has closed: ${q}\nValidators will now check the result. We'll tell you when it's in.\n${link}`;
  }
  if (event.kind === "refundable") {
    return `↩️ Market #${event.marketId} could not be resolved: ${q}\nEvery stake is refundable. Open Claims on the website to get yours back.\n${siteUrl}/claims`;
  }
  if (event.outcome === OUTCOME.INVALID) {
    return `↩️ Market #${event.marketId} was settled as INVALID: ${q}\nYour full stake comes back to you. The bot pays it automatically, or you can claim it now.\n${siteUrl}/claims`;
  }
  const result = event.outcome === OUTCOME.YES ? "YES" : event.outcome === OUTCOME.NO ? "NO" : null;
  if (!result) return null;
  const winning = event.outcome === OUTCOME.YES ? position.yes : position.no;
  if (winning > 0n) {
    return `🎉 You called it! Market #${event.marketId} settled <b>${result}</b>: ${q}\nYour winnings are paid automatically by the bot, or you can claim them now. Share your win from the market page.\n${link}`;
  }
  return `Market #${event.marketId} settled <b>${result}</b>: ${q}\nThis one didn't go your way. New markets are waiting for your next call.\n${siteUrl}/markets`;
}

// The clients come from the lifecycle worker; typed loosely because viem's client generics are very specific.
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function notifyStakers(publicClient: any, manager: Address, events: MarketEvent[], siteUrl: string): Promise<number> {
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
        const text = personalAlertText(event, { yes: position[0], no: position[1] }, siteUrl);
        if (text && await sendPersonalAlertOnce(`${event.kind}:${manager.toLowerCase()}:${event.marketId}:${wallet}`, chatId, text)) sent++;
      }
    } catch (error) {
      console.warn(`Personal alerts for market ${event.marketId} were skipped:`, error instanceof Error ? error.message.slice(0, 120) : "unknown error");
    }
  }
  return sent;
}
