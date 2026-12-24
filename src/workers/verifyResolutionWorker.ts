import "dotenv/config";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { initializeVerifyStore } from "../services/verifyStore.js";
import { fetchRuleEvidence } from "../services/marketEvidenceCollector.js";
import type { MarketProposalInput } from "../services/marketValidation.js";
import { safeReason } from "../services/evidenceAttempts.js";
import { notifyOnce } from "../services/telegramNotifier.js";
import { buildVerifyEvidence, evidenceAttemptDue, evidenceNeedsManualReview, remindersDue } from "../services/verifyResolution.js";
import {
  claimDueRequests, finalizeDueRequests, listAwaitingEvidence, listVotingRequests, proposeOverdueVotes, recordEvidenceAttemptFailure,
  startVoting, timeoutDisputes,
} from "../services/verifyResolutionStore.js";
import { deliverDueCallbacks, queueCallbacks } from "../services/verifyCallbacks.js";
import { adminCard } from "../services/adminMessages.js";
import { flushProviderCallCounts } from "../services/providerCallCounter.js";

/**
 * Asset Oracle Verify worker (pilot). Each run:
 * 1. moves partner questions whose resolveAfter has arrived to AWAITING_EVIDENCE;
 * 2. reads the provider for each (the same readers markets use) and opens validator voting with the evidence, or,
 *    after 6 hours without a usable reading, opens voting for validators to decide from their own sources;
 * 3. reminds validators at 24 and 40 hours, and proposes INVALID when no two agree within 48 hours;
 * 4. finalizes proposed results whose challenge window has ended, and ends disputes left undecided for 7 days;
 * 5. sends due callbacks to partners (signed; retried with growing delays).
 * Off unless VERIFY_ENABLED=true. Votes themselves come from validators through the API.
 */
const LOCK_ID = NETWORK.name === "testnet" ? 4242190 : 4242190 + 100_000;
const MAX_PER_RUN = Math.max(1, Math.min(200, Number(process.env.VERIFY_MAX_PER_RUN) || 50));
const RUN_BUDGET_MS = 4 * 60_000;

const clean = (text: string) => text.replace(/[<>&]/g, "").slice(0, 200);

async function main(): Promise<void> {
  if (process.env.VERIFY_ENABLED !== "true") {
    console.log("Asset Oracle Verify is disabled (VERIFY_ENABLED is not true); nothing to do.");
    return;
  }
  await initializeVerifyStore();
  const lockClient = await database.connect();
  const lock = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [LOCK_ID]);
  if (!lock.rows[0]?.locked) {
    lockClient.release();
    await database.end();
    console.log("Another Verify worker is running; exiting.");
    return;
  }
  try {
    const startedAt = Date.now();
    const claimed = await claimDueRequests(MAX_PER_RUN);
    let opened = 0;
    let manual = 0;
    let waiting = 0;
    let failed = 0;
    for (const request of await listAwaitingEvidence(MAX_PER_RUN)) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      if (!evidenceAttemptDue(request.last_evidence_attempt_at)) {
        waiting++;
        continue;
      }
      const rule = request.resolution_rule as MarketProposalInput["resolutionRule"];
      try {
        const reading = await fetchRuleEvidence({ category: request.category as MarketProposalInput["category"], rule });
        const evidence = buildVerifyEvidence(
          { ...reading, retrievedAt: reading.retrievedAt as string | Date, normalizedValue: reading.normalizedValue },
          { comparison: rule.comparison, targetValue: rule.targetValue },
        );
        if (!evidence) throw new Error("The provider answered but gave no usable number for this metric.");
        if (await startVoting(request.id, evidence, null)) {
          opened++;
          await notifyOnce(`verify-voting:${request.id}`, adminCard({
            icon: "🔎", title: "Partner question ready for your vote",
            facts: [
              ["Question", clean(request.question)],
              ["Provider result", String(evidence.proposedOutcome)],
              ["Value", `${evidence.observedValue} vs ${evidence.comparison} ${evidence.targetValue}`],
            ],
            action: "Vote in the Validators page, Partner questions.",
            tagOwner: false,
          }), "validators");
        }
      } catch (error) {
        const reason = safeReason(error);
        if (evidenceNeedsManualReview(request.resolve_after)) {
          if (await startVoting(request.id, null, "No provider result was available; validators decide from their own sources.")) {
            manual++;
            await notifyOnce(`verify-manual:${request.id}`, adminCard({
              icon: "⚠️", title: "Partner question needs a manual decision",
              lines: ["No provider result was available."],
              facts: [["Question", clean(request.question)]],
              action: "Vote with your source link in the Validators page, Partner questions.",
              tagOwner: false,
            }), "validators");
          }
        } else {
          failed++;
          await recordEvidenceAttemptFailure(request.id, reason).catch(() => undefined);
          console.error(`Verify evidence not collected yet for ${request.id}: ${reason}`);
        }
      }
    }
    // Reminders while a question waits for votes (24 h and 40 h), then the 48-hour deadline: proposed as INVALID.
    for (const open of await listVotingRequests(200)) {
      const due = remindersDue(open.voting_started_at);
      if (due > 0) {
        await notifyOnce(`verify-remind-${due}:${open.id}`, adminCard({
          icon: "⏰", title: "Partner question still needs your vote",
          facts: [["Question", clean(open.question)], ["Open for", due === 1 ? "24 hours" : "40 hours"], ["Becomes INVALID at", "48 hours"]],
          action: "Vote in the Validators page, Partner questions.",
          tagOwner: false,
        }), "validators");
      }
    }
    const overdue = await proposeOverdueVotes(MAX_PER_RUN);
    const finalized = await finalizeDueRequests();
    const timedOut = await timeoutDisputes();
    await queueCallbacks([...finalized, ...timedOut], "result.final");
    // Callbacks to partners: due ones are sent with whatever time is left in this run; the rest wait for the next run.
    const callbacks = await deliverDueCallbacks(50, startedAt + RUN_BUDGET_MS);
    console.log(`Verify run complete: ${claimed} due, ${opened} opened for voting, ${manual} sent to manual review, ${waiting} waiting to retry, ${failed} not collected yet, ${overdue.length} proposed INVALID after 48 h, ${finalized.length} finalized, ${timedOut.length} disputes timed out, callbacks ${callbacks.delivered} delivered / ${callbacks.failed} to retry / ${callbacks.gaveUp} given up.`);
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    lockClient.release();
    await flushProviderCallCounts();
    await database.end();
  }
}

main().catch(async (error) => {
  console.error("Verify worker stopped:", error instanceof Error ? error.message : "Unknown error");
  await database.end().catch(() => undefined);
  process.exitCode = 1;
});
