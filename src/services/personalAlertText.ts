/** Personal alert wording, kept free of database imports so it can be tested on its own. */

export type MarketEvent = { marketId: string; question: string; kind: "closed" | "finalized" | "refundable"; outcome?: number };

const OUTCOME = { YES: 1, NO: 2, INVALID: 3 } as const;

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

