import { activeValidatorAddresses } from "./adminAuth.js";
import { buildDisputeDigest, buildDisputeOverdueDigest, buildDisputeReminder, type DisputeItem } from "./botDigests.js";
import { sendDigestOnce } from "./botAlerts.js";
import { linkedChats, sendPersonalAlertOnce } from "./telegramLinks.js";
import { button, buttonRows, publicSiteUrl, type TelegramPost } from "./telegramMessage.js";

/**
 * Deep audit D2 (12 Dec 2026): if validators leave a dispute undecided for 7 days, the market ends INVALID, everyone is
 * refunded and the disputer's deposit comes back, so a losing staker risks nothing by disputing and wins if the
 * validators are slow. Until the next contract keeps the original result on a timeout, the team's own target is to
 * decide every dispute within 48 hours:
 * - the moment the bot sees a dispute, the validators' group is told (with every validator tagged) and each validator
 *   whose wallet is connected to Telegram gets a personal message;
 * - halfway through the 48 hours, the validators' group is reminded;
 * - past 48 hours, the owner is told in the admin group.
 */
export const DISPUTE_TARGET_MS = 48 * 3_600_000;

/** Pure: when the team aims to have decided a dispute (48 hours after it was filed, never after the contract's deadline). */
export function disputeTargetMs(filedMs: number, deadlineMs: number): number {
  return Math.min(filedMs + DISPUTE_TARGET_MS, deadlineMs);
}

/** Pure: which alerts a dispute filed at `filedMs` is due, given the time now. */
export function disputeStage(filedMs: number, deadlineMs: number, nowMs: number): "new" | "halfway" | "overdue" {
  const target = disputeTargetMs(filedMs, deadlineMs);
  if (nowMs >= target) return "overdue";
  if (nowMs >= filedMs + (target - filedMs) / 2) return "halfway";
  return "new";
}

/** Pure: the personal message one validator gets about one dispute, with a button to the Validators page. */
export function personalDisputeText(item: DisputeItem, siteUrl: string = publicSiteUrl()): TelegramPost {
  const target = item.targetMs ?? item.decideByMs;
  const when = new Date(target).toLocaleString("en-GB", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos",
  });
  const question = item.question.replace(/[<>&]/g, "");
  return {
    text: [
      `⚖️ <b>Market #${item.marketId} was disputed</b>`,
      question,
      "",
      `Please check the staker's evidence and vote by ${when} (Lagos time). If the validators don't decide in time, everyone is refunded.`,
    ].join("\n"),
    buttons: buttonRows([button("⚖️ Open the Validators page", siteUrl, "/validators")]),
  };
}

export type DisputeWatchItem = DisputeItem & { filedMs: number };

/**
 * Sends every dispute alert that is due. Each one goes out once (keyed per market, and per validator for personal
 * messages). Never throws: a failed alert is retried on the next run.
 */
export async function sendDisputeAlerts(items: DisputeWatchItem[], options: {
  key: (key: string) => string;
  label: (text: string) => string;
  nowMs?: number;
  validators?: readonly string[];
}): Promise<void> {
  if (items.length === 0) return;
  const nowMs = options.nowMs ?? Date.now();
  const rows = items.map((item) => ({ ...item, targetMs: disputeTargetMs(item.filedMs, item.decideByMs) }));
  // Every dispute is announced to the validators' group at once; reminders and the owner's alert follow the stages.
  await sendDigestOnce(rows, (item) => options.key(`dispute:${item.marketId}`), (group) => options.label(buildDisputeDigest(group)), "validators");
  const halfway = rows.filter((item) => disputeStage(item.filedMs, item.decideByMs, nowMs) !== "new");
  await sendDigestOnce(halfway, (item) => options.key(`dispute-halfway:${item.marketId}`), (group) => options.label(buildDisputeReminder(group)), "validators");
  const overdue = rows.filter((item) => disputeStage(item.filedMs, item.decideByMs, nowMs) === "overdue");
  await sendDigestOnce(overdue, (item) => options.key(`dispute-overdue:${item.marketId}`), (group) => options.label(buildDisputeOverdueDigest(group)), "admin");
  // Personal messages to each validator whose wallet is connected to Telegram.
  try {
    const validators = (options.validators ?? activeValidatorAddresses()).map((wallet) => wallet.toLowerCase());
    const chats = await linkedChats(validators);
    for (const item of rows) {
      for (const [wallet, chatId] of chats) {
        await sendPersonalAlertOnce(options.key(`dispute:${item.marketId}:${wallet}`), chatId, personalDisputeText(item));
      }
    }
  } catch (error) {
    console.warn("Could not send personal dispute alerts:", error instanceof Error ? error.message.slice(0, 120) : "unknown error");
  }
}
