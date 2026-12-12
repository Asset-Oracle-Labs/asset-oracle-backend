import { database } from "../config/database.js";
import { markAnnounced, notifyKeysOnce, notifyOnce, unclaimedKeys, type TelegramAudience } from "./telegramNotifier.js";
import {
  DIGEST_ROWS_PER_MESSAGE,
  REMINDER_LEAD_MS,
  approveByMs,
  buildApprovalDigest,
  buildApprovalReminder,
  chunkRows,
  digestReady,
  type ApprovalItem,
} from "./botDigests.js";

/**
 * Send one digest for every item that has not been announced yet, grouped into small messages.
 * Each item is announced at most once (its key is recorded), and a failed send is retried on the next run.
 * Returns how many items were announced.
 */
export async function sendDigestOnce<T>(
  items: T[],
  keyOf: (item: T) => string,
  build: (group: T[]) => string,
  audience: TelegramAudience,
): Promise<number> {
  if (items.length === 0) return 0;
  const fresh = await unclaimedKeys(items.map(keyOf), audience);
  const pending = items.filter((item) => fresh.has(keyOf(item)));
  let announced = 0;
  for (const group of chunkRows(pending, DIGEST_ROWS_PER_MESSAGE)) {
    const sent = await notifyKeysOnce(group.map(keyOf), build(group), audience);
    if (sent) announced += group.length;
  }
  return announced;
}

/** Keys match the old one-message alerts, so markets that were already announced are not announced again. */
export function approvalKey(item: Pick<ApprovalItem, "id" | "stage">): string {
  return item.stage === "review" ? `candidate-review:${item.id}` : `approval-needed:${item.id}`;
}

/**
 * While the bot approves generated markets itself, a new market is left out of the owner's table for this long.
 * The generator inserts a run's markets in one go and then approves them in the same run (it stops after 15
 * minutes at most), so a market still waiting after this is one the bot did not approve: it failed a check, or
 * the bot's run stopped. On 12 Dec 2026 the table went out while the bot was still approving: 60 markets that
 * were all approved within the next minute.
 */
export const BOT_APPROVAL_GRACE_MS = 20 * 60_000;

/**
 * The bot could not approve this market and has told the owner why. Its table row counts as sent, so the
 * owner is not told twice, and the reminder before its approve-by time still goes out.
 */
export async function notifyOwnerBotCouldNotApprove(
  key: string,
  text: string,
  market: Pick<ApprovalItem, "id" | "stage">,
): Promise<void> {
  if (await notifyOnce(key, text, "admin")) await markAnnounced([approvalKey(market)], "admin");
}

export function approvalReminderKey(item: ApprovalItem): string {
  return `approval-reminder:${item.stage}:${item.id}`;
}

/**
 * Tell the market creators about newly generated markets in one table, then remind them once,
 * an hour before each deadline. New items are held briefly so a whole generator run becomes one table.
 * With botApproves (automatic approval is on), new items wait BOT_APPROVAL_GRACE_MS first, so markets the
 * bot is about to approve are never sent.
 */
export async function sendApprovalAlerts(
  items: ApprovalItem[],
  now: number = Date.now(),
  options: { botApproves?: boolean } = {},
): Promise<void> {
  const open = items.filter((item) => Number.isFinite(item.closesAtMs) && item.closesAtMs > now);
  if (open.length === 0) return;

  // Approvals are the owner's (and market creators') job: the admin group.
  // While the bot approves generated markets itself, only markets it has not approved after the grace period
  // reach the owner: ones it could not approve, or ones left by a bot run that stopped.
  const fresh = await unclaimedKeys(open.map(approvalKey), "admin");
  const newItems = open
    .filter((item) => fresh.has(approvalKey(item)))
    .filter((item) => !options.botApproves || now - item.createdMs >= BOT_APPROVAL_GRACE_MS)
    .sort((a, b) => a.closesAtMs - b.closesAtMs);
  if (digestReady(newItems, now)) {
    await sendDigestOnce(newItems, approvalKey, buildApprovalDigest, "admin");
  }

  // Items that were announced earlier and are now within an hour of their approve-by time.
  const due = open.filter((item) => {
    if (fresh.has(approvalKey(item))) return false;
    const deadline = approveByMs(item.closesAtMs);
    return now >= deadline - REMINDER_LEAD_MS && now < deadline;
  }).sort((a, b) => a.closesAtMs - b.closesAtMs);
  await sendDigestOnce(due, approvalReminderKey, buildApprovalReminder, "admin");
}

type PendingProposal = { id: string; question: unknown; closesAt: unknown; submittedAt: unknown; status: string };

/** Automated proposals that are waiting for approval, as digest items. Old backlog is left out. */
export function approvalItemsFromProposals(proposals: PendingProposal[], now: number = Date.now()): ApprovalItem[] {
  const items: ApprovalItem[] = [];
  for (const proposal of proposals) {
    if (proposal.status !== "PENDING_APPROVAL") continue;
    const createdMs = Date.parse(String(proposal.submittedAt));
    const closesAtMs = Date.parse(String(proposal.closesAt));
    if (!Number.isFinite(createdMs) || !Number.isFinite(closesAtMs)) continue;
    if (now - createdMs > 24 * 3_600_000) continue;
    items.push({
      id: String(proposal.id),
      question: String(proposal.question).replace(/[<>&]/g, ""),
      closesAtMs,
      stage: "approve",
      createdMs,
    });
  }
  return items;
}

/** Generated candidates that are waiting for the owner to review, as digest items. */
export async function listCandidateApprovalItems(): Promise<ApprovalItem[]> {
  const result = await database.query<{ id: string; created_at: string | Date; proposal: { question?: unknown; closesAt?: unknown } | string }>(
    `SELECT id, created_at, proposal FROM market_generation_candidates
      WHERE status = 'PENDING_REVIEW'
        AND created_at > NOW() - INTERVAL '24 hours'
        AND (proposal->>'closesAt')::timestamptz > NOW()
      ORDER BY created_at ASC LIMIT 60`,
  );
  const items: ApprovalItem[] = [];
  for (const row of result.rows) {
    const proposal = typeof row.proposal === "string"
      ? JSON.parse(row.proposal) as { question?: unknown; closesAt?: unknown }
      : row.proposal;
    const closesAtMs = Date.parse(String(proposal.closesAt ?? ""));
    const createdMs = new Date(row.created_at).getTime();
    if (!Number.isFinite(closesAtMs) || !Number.isFinite(createdMs)) continue;
    items.push({
      id: String(row.id),
      question: String(proposal.question ?? "New market").replace(/[<>&]/g, ""),
      closesAtMs,
      stage: "review",
      createdMs,
    });
  }
  return items;
}
