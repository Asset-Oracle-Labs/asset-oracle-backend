/**
 * Bot pre-check of Regional creator proposals.
 *
 * A Regional creator (REGIONAL_CREATOR_WALLET_ADDRESSES) proposes Regional markets for free. On every lifecycle run
 * the bot pre-checks each new proposal: one that fails is rejected with the reason; one that passes waits for the
 * owner wallet, which alone approves it. The bot never approves. Once the owner approves, the lifecycle bot publishes
 * it as an ordinary market (createMarket), so it resolves by validator votes like any other manual market.
 *
 * The checks:
 *  - it is still a Regional market and still passes the current market rules (provider, metric, query, dates);
 *  - its wallet is still a Regional creator (removing an address stops its waiting proposals);
 *  - it closes far enough ahead for the bot to publish it and for people to stake (REGIONAL_CREATOR_MIN_LEAD_MINUTES);
 *  - it does not repeat a question that is already waiting or live.
 *
 * REGIONAL_CREATOR_AUTO_APPROVE_ENABLED=false skips the pre-check: proposals then go to the owner unchecked.
 *
 * No database or network imports here: the worker passes the real functions in, so the flow can be tested.
 */
import { adminCard } from "./adminMessages.js";

export const DEFAULT_MIN_LEAD_MINUTES = 120;
export const DEFAULT_MAX_PENDING_PER_WALLET = 10;

export type ReviewableProposal = {
  id: string;
  walletAddress?: string | null;
  question: string;
  category: string;
  closesAt: string;
};

export type ReviewCheck = { ok: true } | { ok: false; reason: string };

export type RegionalReviewDeps = {
  listPending: () => Promise<ReviewableProposal[]>;
  /** The current market rules (marketProposalSchema); returns the first problem, or null when valid. */
  validate: (proposal: ReviewableProposal) => string | null;
  isCreator: (wallet: string) => boolean;
  isDuplicate: (proposal: ReviewableProposal) => Promise<boolean>;
  /** The pre-check passed: record it; the proposal now waits for the owner. */
  pass: (id: string) => Promise<unknown | undefined>;
  reject: (id: string, note: string) => Promise<unknown | undefined>;
  notifyOwner: (key: string, text: string) => Promise<void>;
  now?: number;
  minLeadMinutes?: number;
};

export type RegionalReviewReport = { passed: number; rejected: number; skipped: number };

/** On unless REGIONAL_CREATOR_AUTO_APPROVE_ENABLED is "false". */
export function regionalAutoApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.REGIONAL_CREATOR_AUTO_APPROVE_ENABLED ?? "true").trim().toLowerCase() !== "false";
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function minLeadMinutes(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.REGIONAL_CREATOR_MIN_LEAD_MINUTES, DEFAULT_MIN_LEAD_MINUTES);
}

export function maxPendingPerWallet(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.REGIONAL_CREATOR_MAX_PENDING, DEFAULT_MAX_PENDING_PER_WALLET);
}

/** Checks that need no database: category, closing lead time. Also used when the proposal is submitted. */
export function checkRegionalBasics(
  proposal: { category: string; closesAt: string },
  now = Date.now(),
  leadMinutes = DEFAULT_MIN_LEAD_MINUTES,
): ReviewCheck {
  if (proposal.category !== "Regional") {
    return { ok: false, reason: "Regional creators can only propose Regional markets." };
  }
  const closesAt = Date.parse(proposal.closesAt);
  if (!Number.isFinite(closesAt)) return { ok: false, reason: "The closing time is not a valid date." };
  if (closesAt < now + leadMinutes * 60_000) {
    const hours = leadMinutes % 60 === 0 ? `${leadMinutes / 60} hour${leadMinutes === 60 ? "" : "s"}` : `${leadMinutes} minutes`;
    return { ok: false, reason: `The market must close at least ${hours} after it is checked, so the owner can approve it and people can stake.` };
  }
  return { ok: true };
}

const clean = (text: string) => text.replace(/[<>&]/g, "").slice(0, 200);

export async function runRegionalCreatorReview(deps: RegionalReviewDeps): Promise<RegionalReviewReport> {
  const report: RegionalReviewReport = { passed: 0, rejected: 0, skipped: 0 };
  const now = deps.now ?? Date.now();
  const lead = deps.minLeadMinutes ?? DEFAULT_MIN_LEAD_MINUTES;

  for (const proposal of await deps.listPending()) {
    const reason = await rejectionReason(proposal, deps, now, lead);
    if (reason) {
      const rejected = await deps.reject(proposal.id, `Rejected by the bot's check: ${reason}`);
      if (!rejected) { report.skipped++; continue; } // decided by the owner in the meantime
      // The creator sees the reason on his page; nobody else needs to act, so nothing is announced.
      report.rejected++;
      continue;
    }
    const passed = await deps.pass(proposal.id);
    if (passed) {
      report.passed++;
      await deps.notifyOwner(`regional-check:${proposal.id}`, adminCard({
        icon: "🌍", title: "Regional market waiting for your approval",
        lines: ["It passed the bot's checks."],
        facts: [["Market", clean(proposal.question)]],
        action: "Approve or reject it in Admin.",
      }));
    } else {
      report.skipped++;
    }
  }
  return report;
}

async function rejectionReason(
  proposal: ReviewableProposal,
  deps: RegionalReviewDeps,
  now: number,
  lead: number,
): Promise<string | null> {
  if (!proposal.walletAddress || !deps.isCreator(proposal.walletAddress)) {
    return "the proposing wallet is no longer a Regional creator.";
  }
  const basics = checkRegionalBasics(proposal, now, lead);
  if (!basics.ok) return basics.reason;
  const invalid = deps.validate(proposal);
  if (invalid) return invalid;
  if (await deps.isDuplicate(proposal)) return "the same question is already waiting or live.";
  return null;
}
