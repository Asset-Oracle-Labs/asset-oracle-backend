/**
 * Automatic approval of generated markets (owner + bot model). The bot promotes each generated candidate and approves
 * it, running the same checks a person's promotion runs (current market rules, live closing window, category). Any
 * candidate that fails is left for the owner and announced on Telegram with the reason. Publication on-chain stays
 * with the lifecycle bot, which already publishes approved markets.
 *
 * Only markets generated from the owner's approved templates are approved this way. Paid proposals written by users
 * are never approved automatically: they still go to the owner.
 *
 * No database or network imports here: the worker passes the real functions in, so the flow can be tested.
 */
import { adminCard } from "./adminMessages.js";

/** On unless MARKET_AUTO_APPROVE_ENABLED is "false" (the owner's switch to pause it). */
export function autoApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.MARKET_AUTO_APPROVE_ENABLED ?? "true").trim().toLowerCase() !== "false";
}

export type AutoApprovalDeps = {
  listPending: () => Promise<Array<{ id: string; proposal: { question: string } }>>;
  promote: (candidateId: string) => Promise<{ result: "UPDATED" | "NOT_FOUND" | "CONFLICT" | "INVALID"; proposal?: { id: string }; reason?: string }>;
  approve: (proposalId: string) => Promise<unknown | undefined>;
  /** Tells the owner why the bot left this market for them. market says which approval table row it replaces. */
  notifyOwner: (key: string, text: string, market: { id: string; stage: "review" | "approve" }) => Promise<void>;
};

export type AutoApprovalReport = { approved: number; needsOwner: number; skipped: number };

const clean = (text: string) => text.replace(/[<>&]/g, "").slice(0, 200);

export async function runAutoApproval(deps: AutoApprovalDeps): Promise<AutoApprovalReport> {
  const report: AutoApprovalReport = { approved: 0, needsOwner: 0, skipped: 0 };
  for (const candidate of await deps.listPending()) {
    const question = clean(candidate.proposal.question ?? "");
    const promoted = await deps.promote(candidate.id);
    if (promoted.result === "NOT_FOUND" || promoted.result === "CONFLICT") {
      report.skipped++; // reviewed by someone else in the meantime
      continue;
    }
    if (promoted.result === "INVALID" || !promoted.proposal) {
      report.needsOwner++;
      await deps.notifyOwner(`auto-approve-invalid:${candidate.id}`, adminCard({
        icon: "⚠️", title: "Generated market not approved automatically",
        facts: [["Market", question], ["Reason", clean(promoted.reason ?? "it failed the market checks")]],
        action: "Review it in Admin → Generated markets.",
      }), { id: candidate.id, stage: "review" });
      continue;
    }
    const approved = await deps.approve(promoted.proposal.id);
    if (approved) {
      report.approved++;
    } else {
      report.needsOwner++;
      await deps.notifyOwner(`auto-approve-late:${promoted.proposal.id}`, adminCard({
        icon: "⚠️", title: "Generated market could not be approved automatically",
        lines: ["It closes too soon, or it changed after it was generated."],
        facts: [["Market", question]],
        action: "Check it in Admin → Generated markets.",
      }), { id: promoted.proposal.id, stage: "approve" });
    }
  }
  return report;
}

export type FinishDeps = {
  /** Takes the generator's own lock without waiting; false while a generator run is going. */
  tryLock: () => Promise<boolean>;
  unlock: () => Promise<void>;
  /** The generator's clean-up before approval: removed market types expire, replaced sports singles are dismissed. */
  tidy: () => Promise<void>;
  approval: AutoApprovalDeps;
};

/**
 * Finishes a generator run's approvals when the run stopped part-way (owner, 28 Dec 2026: a bot deploy at 07:32 Lagos
 * restarted the bot in the middle of the Regional run's approvals, so 25 weather, air and rain markets waited for the
 * next run, and the owner was asked to review them). The lifecycle bot calls this every minute. It does nothing while
 * a generator run holds its lock, since that run approves its own markets; otherwise it approves what is left, with
 * the same checks and the same owner alerts as the generator. Returns null when it did not run.
 */
export async function finishInterruptedApprovals(deps: FinishDeps): Promise<AutoApprovalReport | null> {
  if (!(await deps.tryLock())) return null;
  try {
    await deps.tidy();
    return await runAutoApproval(deps.approval);
  } finally {
    await deps.unlock().catch(() => undefined);
  }
}
