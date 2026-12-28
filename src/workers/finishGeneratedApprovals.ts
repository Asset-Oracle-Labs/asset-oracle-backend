import { database } from "../config/database.js";
import { matchCardSettings } from "../services/matchCardKeeper.js";
import { dismissReplacedCandidates } from "../services/matchCardStore.js";
import { REPLACED_SINGLE_SOURCES } from "../services/matchCardGenerator.js";
import { expireRemovedTemplateCandidates, listInterruptedMarketCandidates, reviewMarketCandidate } from "../services/marketGenerationStore.js";
import { loadCurrentTemplateKeys } from "../services/currentTemplates.js";
import { decideAutomatedMarketProposal } from "../services/marketStore.js";
import { finishInterruptedApprovals, type AutoApprovalReport } from "../services/marketAutoApproval.js";
import { notifyOwnerBotCouldNotApprove } from "../services/botAlerts.js";
import { GENERATOR_LOCK_ID } from "./generatorLock.js";

/** Generated markets must have waited this long before the lifecycle bot finishes them (the generator's own run first). */
const MIN_AGE_MINUTES = 2;

/**
 * Approves the generated markets a stopped generator run left waiting (see finishInterruptedApprovals). Cheap when
 * there are none: one query, no lock. Returns null when nothing was waiting or a generator run is going.
 */
export async function finishGeneratedApprovals(): Promise<AutoApprovalReport | null> {
  const waiting = await listInterruptedMarketCandidates(MIN_AGE_MINUTES, 1);
  if (waiting.length === 0) return null;
  const client = await database.connect();
  try {
    return await finishInterruptedApprovals({
      tryLock: async () => Boolean((await client.query("SELECT pg_try_advisory_lock($1) AS locked", [GENERATOR_LOCK_ID])).rows[0]?.locked),
      unlock: async () => { await client.query("SELECT pg_advisory_unlock($1)", [GENERATOR_LOCK_ID]); },
      tidy: async () => {
        const current = loadCurrentTemplateKeys();
        if (current) await expireRemovedTemplateCandidates(current.map((template) => template.id));
        if (matchCardSettings().contract) await dismissReplacedCandidates(REPLACED_SINGLE_SOURCES);
      },
      approval: {
        listPending: () => listInterruptedMarketCandidates(MIN_AGE_MINUTES),
        promote: (candidateId) => reviewMarketCandidate({ candidateId, decision: "PROMOTED", reviewerAddress: "automation-bot" }),
        approve: (proposalId) => decideAutomatedMarketProposal(proposalId, "APPROVED"),
        notifyOwner: (key, text, market) => notifyOwnerBotCouldNotApprove(key, text, market),
      },
    });
  } finally {
    client.release();
  }
}
