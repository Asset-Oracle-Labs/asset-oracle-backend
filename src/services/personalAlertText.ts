/**
 * Personal alert wording (redesigned with the owner, 13 Dec 2026), kept free of database imports so it can be tested
 * on its own. Each message has a bold headline, the market's question in bold, a line or two in plain words, and a
 * button to the right page instead of a bare link.
 */
import { button, buttonRows, type TelegramPost } from "./telegramMessage.js";
import { REFUND_REASON_TEXT, type RefundReason } from "./refundReasons.js";

/** `reason`: why a refundable market is refunded, when the bot knows it (owner's request, 21 Dec 2026). */
export type MarketEvent = { marketId: string; question: string; kind: "closed" | "finalized" | "refundable"; outcome?: number; reason?: RefundReason };

const OUTCOME = { YES: 1, NO: 2, INVALID: 3 } as const;

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const bold = (question: string) => `<b>${escapeHtml(question)}</b>`;

/** "25", "12.5" or "0.75" from an amount in the token's smallest units. */
export function tokenText(amount: bigint, decimals: number): string {
  const unit = 10n ** BigInt(Math.max(0, decimals));
  const whole = amount / unit;
  const cents = ((amount % unit) * 100n) / unit;
  return cents === 0n ? whole.toLocaleString("en-US") : `${whole.toLocaleString("en-US")}.${String(cents).padStart(2, "0").replace(/0$/, "")}`;
}

/** "25 USDT on YES", or both sides when the person backed both. Null without a token or a stake. */
function stakeLine(position: { yes: bigint; no: bigint }, token?: { decimals: number; symbol: string }): string | null {
  if (!token) return null;
  const sides = [position.yes > 0n ? `${tokenText(position.yes, token.decimals)} ${escapeHtml(token.symbol)} on YES` : null, position.no > 0n ? `${tokenText(position.no, token.decimals)} ${escapeHtml(token.symbol)} on NO` : null].filter(Boolean);
  return sides.length ? `Your stake: ${sides.join(" and ")}.` : null;
}

/** The message for one person who staked on a market. Pure, so it can be tested. */
export function personalAlertText(event: MarketEvent, position: { yes: bigint; no: bigint }, siteUrl: string, token?: { decimals: number; symbol: string }): TelegramPost | null {
  const q = bold(event.question);
  const market = `/markets/${event.marketId}`;
  if (event.kind === "closed") {
    const stake = stakeLine(position, token);
    return {
      text: ["🔒 <b>Market closed</b>", q, ...(stake ? [stake] : []), "Validators are checking the result now. We'll message you when it's in."].join("\n"),
      buttons: buttonRows([button("👀 Follow the result", siteUrl, market)]),
    };
  }
  if (event.kind === "refundable" || event.outcome === OUTCOME.INVALID) {
    const reason = event.kind === "refundable" ? event.reason : "invalid";
    const why = reason
      ? `${REFUND_REASON_TEXT[reason]} Every stake is refunded in full.`
      : "This market couldn't be settled, so every stake is refundable in full.";
    return {
      text: ["↩️ <b>Your stake is coming back</b>", q, why, "The bot pays it back automatically, or you can claim it now."].join("\n"),
      buttons: buttonRows([button("↩️ Get my refund", siteUrl, "/claims")]),
    };
  }
  const result = event.outcome === OUTCOME.YES ? "YES" : event.outcome === OUTCOME.NO ? "NO" : null;
  if (!result) return null;
  const winning = event.outcome === OUTCOME.YES ? position.yes : position.no;
  if (winning > 0n) {
    return {
      text: ["🎉 <b>You called it!</b>", q, `Settled <b>${result}</b>, the side you picked.`, "", "💰 Your winnings are paid automatically, or you can claim them now."].join("\n"),
      buttons: buttonRows([button("💰 Claim winnings", siteUrl, "/claims"), button("📣 Share my win", siteUrl, market)]),
    };
  }
  return {
    text: ["😔 <b>Not this time</b>", q, `Settled <b>${result}</b>. This one didn't go your way.`, "New markets are open for your next call."].join("\n"),
    buttons: buttonRows([button("🔮 See open markets", siteUrl, "/markets")]),
  };
}

/** A market the person follows closes within the hour. */
export function watchClosingPost(question: string, yesPercent: number, marketId: string, siteUrl: string): TelegramPost {
  return {
    text: ["⏰ <b>Closing in under an hour</b>", bold(question), `You're following this market. The crowd says ${Math.round(yesPercent)}% YES.`].join("\n"),
    buttons: buttonRows([button("🔮 Make your prediction", siteUrl, `/markets/${marketId}`)]),
  };
}

/** The crowd on a market the person follows moved 10 points or more. */
export function watchOddsPost(question: string, from: number, to: number, marketId: string, siteUrl: string): TelegramPost {
  return {
    text: [`${to >= from ? "📈" : "📉"} <b>The crowd moved</b>`, bold(question), `YES went from ${Math.round(from)}% to ${Math.round(to)}%.`].join("\n"),
    buttons: buttonRows([button("📊 See the market", siteUrl, `/markets/${marketId}`)]),
  };
}

/** A market the person follows settled. */
export function watchSettledPost(question: string, outcome: number, marketId: string, siteUrl: string): TelegramPost {
  const line = outcome === OUTCOME.YES ? "It settled <b>YES</b>." : outcome === OUTCOME.NO ? "It settled <b>NO</b>." : "It couldn't be settled, so every stake was refunded.";
  return {
    text: ["⭐ <b>A market you follow settled</b>", bold(question), line].join("\n"),
    buttons: buttonRows([button("📊 See the result", siteUrl, `/markets/${marketId}`)], [button("🔮 See open markets", siteUrl, "/markets")]),
  };
}

/** Replies to the bot's own commands in a private chat. */
export function connectedPost(wallet: string, siteUrl: string): TelegramPost {
  return {
    text: [
      "✅ <b>You're connected</b>",
      `Alerts for wallet <code>${escapeHtml(wallet.slice(0, 6))}…${escapeHtml(wallet.slice(-4))}</code> will come here: when a market you're in closes, when results are in, and when you're paid or refunded.`,
      "",
      "<i>Send /stop any time to turn alerts off.</i>",
    ].join("\n"),
    buttons: buttonRows([button("📂 My portfolio", siteUrl, "/portfolio")]),
  };
}

export function linkExpiredPost(siteUrl: string): TelegramPost {
  return {
    text: ["⌛ <b>That link has expired</b>", "Open your portfolio on the website and tap <b>Connect Telegram</b> for a new one."].join("\n"),
    buttons: buttonRows([button("📂 Open my portfolio", siteUrl, "/portfolio")]),
  };
}

export function alertsOffPost(siteUrl: string): TelegramPost {
  return {
    text: ["🔕 <b>Alerts are off</b>", "You won't get messages here any more. Connect again from your portfolio whenever you like."].join("\n"),
    buttons: buttonRows([button("🔔 Turn alerts back on", siteUrl, "/portfolio")]),
  };
}

export function helpPost(siteUrl: string): TelegramPost {
  return {
    text: [
      "👋 <b>This is the Asset Oracle bot</b>",
      "To get alerts about your predictions, open your portfolio on the website and tap <b>Connect Telegram</b>.",
      "",
      "<i>Send /stop any time to turn alerts off.</i>",
    ].join("\n"),
    buttons: buttonRows([button("📂 Open my portfolio", siteUrl, "/portfolio")]),
  };
}
