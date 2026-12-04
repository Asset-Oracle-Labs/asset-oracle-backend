import "dotenv/config";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { initializeMarketStore, listApprovedMarketProposalsForEvidence } from "../services/marketStore.js";
import { selectEvidenceEligibleProposals, selectEvidenceMissedProposals } from "./marketEvidencePolicy.js";
import { sendDigestOnce } from "../services/botAlerts.js";
import { buildEvidenceMissedDigest, buildManualCheckDigest } from "../services/evidenceAlerts.js";
import { approveCollectedEvidence, hasUsableOutcome } from "../services/evidenceAutoApproval.js";
import {
  ensureAttemptColumns,
  clearAttemptFailure,
  recordAttemptFailure,
  safeReason,
} from "../services/evidenceAttempts.js";
import {
  initializeMarketEvidenceStore,
  listMarketEvidence,
  getLatestMarketEvidenceAttemptAt,
  recordMarketEvidenceAttempt,
} from "../services/marketEvidenceStore.js";
import { collectMarketEvidence } from "../services/marketEvidenceCollector.js";
import { readManyPools } from "../services/crowdOdds.js";

/** On-chain statuses that need no result: REFUNDABLE (one side or nobody staked, or timed out) and CANCELLED. */
const NO_RESULT_NEEDED = new Set([4, 5]);

/**
 * Proposals whose market needs no result any more, so no evidence is collected and no "missing evidence" alert is
 * sent for them. A failed read leaves the proposal in (the old behaviour), never out.
 */
async function noResultNeeded(proposals: Array<{ id: string; onchainMarketId?: string | null; onchainManagerAddress?: string | null }>): Promise<Set<string>> {
  const out = new Set<string>();
  const byManager = new Map<string, Array<{ id: string; marketId: string }>>();
  for (const proposal of proposals) {
    const manager = proposal.onchainManagerAddress?.trim();
    const marketId = proposal.onchainMarketId?.trim();
    if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager) || !marketId || !/^[1-9][0-9]*$/.test(marketId)) continue;
    byManager.set(manager.toLowerCase(), [...(byManager.get(manager.toLowerCase()) ?? []), { id: proposal.id, marketId }]);
  }
  for (const [manager, items] of byManager) {
    try {
      const pools = await readManyPools(manager as `0x${string}`, items.map((item) => item.marketId));
      for (const item of items) {
        const status = pools.get(item.marketId)?.status;
        if (status !== undefined && NO_RESULT_NEEDED.has(status)) out.add(item.id);
      }
    } catch (error) {
      console.warn("Could not read market statuses; checking evidence for all of them:", error instanceof Error ? error.message : "unknown error");
    }
  }
  return out;
}

// Testnet keeps its historical lock number; mainnet gets its own so the two never block each other on a shared database.
const LOCK_ID = NETWORK.name === "testnet" ? 4242182 : 4242182 + 100_000;
/** Every ready market is handled in one run; this is only a safety ceiling. */
const MAX_MARKETS_PER_RUN = Math.max(1, Math.min(300, Number(process.env.MARKET_EVIDENCE_MAX_PER_RUN) || 100));
/** A run stops starting new markets after this long, so the next run can pick up the rest. */
const RUN_BUDGET_MS = 6 * 60_000;
/** After a failed attempt the market waits here (as "not ready") before the bot tries it again. */
const DEFAULT_RETRY_MINUTES = Math.max(1, Number(process.env.MARKET_EVIDENCE_RETRY_MINUTES) || 5);
const CATEGORY_RETRY_ENV: Record<string, string> = {
  "Digital Assets": "MARKET_EVIDENCE_DIGITAL_ASSETS_RETRY_MINUTES",
  RWA: "MARKET_EVIDENCE_RWA_RETRY_MINUTES",
  Sports: "MARKET_EVIDENCE_SPORTS_RETRY_MINUTES",
  Economics: "MARKET_EVIDENCE_ECONOMICS_RETRY_MINUTES",
  Regional: "MARKET_EVIDENCE_REGIONAL_RETRY_MINUTES",
};
// CoinGecko's Demo plan allows about 10,000 calls a month, so crypto retries are spaced wider.
const CATEGORY_DEFAULT_RETRY_MINUTES: Record<string, number> = { "Digital Assets": 15 };

function retryMinutesFor(category: string): number {
  const key = CATEGORY_RETRY_ENV[category];
  const configured = key ? Number(process.env[key]) : NaN;
  const fallback = CATEGORY_DEFAULT_RETRY_MINUTES[category] ?? DEFAULT_RETRY_MINUTES;
  return Math.max(1, Number.isFinite(configured) && configured > 0 ? configured : fallback);
}

async function main(): Promise<void> {
  if (process.env.MARKET_EVIDENCE_WORKER_ENABLED !== "true") {
    console.log("Market evidence worker is disabled. Set MARKET_EVIDENCE_WORKER_ENABLED=true only when scheduling is intentionally enabled.");
    return;
  }

  await initializeMarketStore();
  await initializeMarketEvidenceStore();
  await ensureAttemptColumns();
  const lockClient = await database.connect();
  const lockResult = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [LOCK_ID]);
  if (!lockResult.rows[0]?.locked) {
    lockClient.release();
    await database.end();
    console.log("Another market evidence worker is running; exiting.");
    return;
  }

  try {
    const startedAt = Date.now();
    const approved = await listApprovedMarketProposalsForEvidence();
    // Ready markets only: provider-backed, observation time arrived, still inside the bot's window.
    const candidates = selectEvidenceEligibleProposals(approved);
    const missedCandidates = selectEvidenceMissedProposals(approved);
    // Markets that closed as refundable (one side or nobody staked) or were cancelled need no result and no evidence.
    const skip = await noResultNeeded([...candidates, ...missedCandidates]);
    const ready = candidates.filter((proposal) => !skip.has(proposal.id));
    if (skip.size > 0) console.log(`Evidence: ${skip.size} market(s) need no result (refundable or cancelled); skipped.`);

    const approvedNow: typeof approved = [];
    const noOutcome: typeof approved = [];
    let waiting = 0;
    let failed = 0;
    let alreadyHave = 0;
    let attempted = 0;
    for (const proposal of ready) {
      if (attempted >= MAX_MARKETS_PER_RUN || Date.now() - startedAt > RUN_BUDGET_MS) break;
      // Evidence is collected once. If the bot or the owner already stored it, leave it alone.
      if ((await listMarketEvidence(proposal.id)).length > 0) {
        alreadyHave++;
        continue;
      }
      const provider = proposal.resolutionRule.sourceId.trim().toLowerCase();
      // A market that was tried and failed stays "not ready" until its retry time comes.
      const latestAttempt = await getLatestMarketEvidenceAttemptAt(proposal.id, provider);
      if (latestAttempt && Date.now() - Date.parse(latestAttempt) < retryMinutesFor(proposal.category) * 60_000) {
        waiting++;
        continue;
      }
      attempted++;
      try {
        await recordMarketEvidenceAttempt(proposal.id, provider);
        const result = await collectMarketEvidence(proposal.id);
        await clearAttemptFailure(proposal.id, provider);
        // The bot approves evidence that holds a real outcome. Without one it is left for the validators.
        if (result.inserted) {
          if (hasUsableOutcome(result.evidence.normalizedValue) && await approveCollectedEvidence(result.evidence.id)) approvedNow.push(proposal);
          else noOutcome.push(proposal);
        }
        console.log(`Evidence ${result.inserted ? "stored" : "unchanged"} for proposal ${proposal.id} using ${provider}.`);
      } catch (error) {
        failed++;
        const reason = safeReason(error);
        await recordAttemptFailure(proposal.id, provider, reason).catch(() => undefined);
        console.error(`Evidence not collected yet for proposal ${proposal.id} (${provider}): ${reason}`);
      }
    }

    // Evidence the bot approved needs nobody's action (the vote table follows), so it is not announced.

    // The provider answered but gave no outcome: the bot does not approve it, and the validators are asked to check by hand.
    if (noOutcome.length > 0) {
      try {
        await sendDigestOnce(
          noOutcome,
          (item) => `evidence-no-outcome:${item.id}`,
          (group) => buildManualCheckDigest(group.map((item) => ({ question: String(item.question).replace(/[<>&]/g, "") }))),
          "validators",
        );
      } catch (error) {
        console.error("Could not send the no-outcome alert:", error instanceof Error ? error.message : "Unknown error");
      }
    }

    // The bot's window has closed and nothing was stored: tell the owner and validators (once per market).
    const missed: typeof approved = [];
    for (const proposal of missedCandidates.filter((item) => !skip.has(item.id))) {
      if ((await listMarketEvidence(proposal.id)).length === 0) missed.push(proposal);
    }
    if (missed.length > 0) {
      try {
        // Both act on it: the owner collects the evidence, the validators research by hand.
        const build = (group: typeof missed) => buildEvidenceMissedDigest(group.map((item) => ({ question: String(item.question).replace(/[<>&]/g, "") })));
        await sendDigestOnce(missed, (item) => `evidence-needs-admin:${item.id}`, build, "admin");
        await sendDigestOnce(missed, (item) => `evidence-needs-validators:${item.id}`, build, "validators");
      } catch (error) {
        console.error("Could not send the missed-evidence alert:", error instanceof Error ? error.message : "Unknown error");
      }
    }
    // A market the provider cannot answer yet is normal and is retried; it is not a failed run.
    console.log(`Market evidence run complete: ${ready.length} ready, ${alreadyHave} already collected, ${approvedNow.length} approved by the bot, ${noOutcome.length} without an outcome, ${waiting} waiting to retry, ${failed} not collected yet, ${attempted} attempted.`);
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    lockClient.release();
    await database.end();
  }
}

main().catch(async (error) => {
  console.error("Market evidence worker stopped:", error instanceof Error ? error.message : "Unknown error");
  await database.end().catch(() => undefined);
  process.exitCode = 1;
});
