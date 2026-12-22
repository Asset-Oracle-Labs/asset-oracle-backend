import "dotenv/config";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { initializeMarketGenerationStore } from "../services/marketGenerationStore.js";
import { generateNextMarketCandidate } from "../services/marketProposalGenerator.js";
import { expireRemovedTemplateCandidates, listPendingMarketCandidates, reviewMarketCandidate } from "../services/marketGenerationStore.js";
import { loadCurrentTemplateKeys, TEMPLATES_FILE } from "../services/currentTemplates.js";
import { repositoryConfigJson } from "../services/networkConfig.js";
import { decideAutomatedMarketProposal } from "../services/marketStore.js";
import { autoApprovalEnabled, runAutoApproval } from "../services/marketAutoApproval.js";
import { notifyOwnerBotCouldNotApprove } from "../services/botAlerts.js";
import { generatorCategoryAt } from "./botSchedule.js";
import type { MarketProposalInput } from "../services/marketValidation.js";

// Must be unique per worker: evidence = 4242182, resolution verification = 4242183,
// lifecycle = 42421001. Sharing an ID makes one worker silently skip its run.
// Testnet keeps its historical lock number; mainnet gets its own so the two never block each other on a shared database.
const LOCK_ID = NETWORK.name === "testnet" ? 4242184 : 4242184 + 100_000;

// The approved templates live in the repository (they hold market wording only, no credentials).
// When this file exists it is the source of truth and replaces the MARKET_GENERATION_TEMPLATES_JSON secret.
// Mainnet also adds config/market-generation-templates.mainnet-extra.json (its richer market set).
function loadRepositoryTemplates(): void {
  const json = repositoryConfigJson(TEMPLATES_FILE, NETWORK.name);
  if (!json) return;
  process.env.MARKET_GENERATION_TEMPLATES_JSON = json;
  console.log(`Using market templates from ${TEMPLATES_FILE}${NETWORK.name === "mainnet" ? " with the mainnet extras" : ""}.`);
}

async function main(): Promise<void> {
  if (process.env.MARKET_PROPOSAL_GENERATOR_ENABLED !== "true") {
    console.log("Market proposal generator is disabled.");
    return;
  }
  loadRepositoryTemplates();
  await initializeMarketGenerationStore();
  const client = await database.connect();
  const lock = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [LOCK_ID]);
  if (!lock.rows[0]?.locked) {
    client.release();
    await database.end();
    console.log("Another proposal generator is running; exiting.");
    return;
  }
  try {
    // Each run time has its own category (botSchedule.ts); a run at another time takes the next category in turn.
    const fixed = generatorCategoryAt(process.env.GENERATOR_RUN_TIME, process.env) as MarketProposalInput["category"] | undefined;
    if (fixed) console.log(`Run at ${process.env.GENERATOR_RUN_TIME} (Lagos): ${fixed}.`);
    const result = await generateNextMarketCandidate(fixed);
    console.log("Market proposal generation complete:", result);
    // Owner + bot model: generated markets are promoted and approved here (same checks as a person's promotion);
    // the lifecycle bot then publishes them. Anything that fails is left for the owner, with a Telegram alert.
    // MARKET_AUTO_APPROVE_ENABLED=false pauses this, and markets wait for the owner instead.
    // Candidates from market types the owner has removed are expired first, so they can never go live.
    const current = loadCurrentTemplateKeys();
    if (current) {
      const expired = await expireRemovedTemplateCandidates(current.map((template) => template.id));
      if (expired > 0) console.log(`Expired ${expired} waiting candidate(s) from removed market types.`);
    }
    if (autoApprovalEnabled()) {
      const approval = await runAutoApproval({
        // The whole queue each run, oldest first, so nothing is left for the owner just because of volume.
        listPending: () => listPendingMarketCandidates(1000, "oldest"),
        promote: (candidateId) => reviewMarketCandidate({ candidateId, decision: "PROMOTED", reviewerAddress: "automation-bot" }),
        approve: (proposalId) => decideAutomatedMarketProposal(proposalId, "APPROVED"),
        // One message per market the bot leaves for the owner, with the reason; the approval table then skips it.
        notifyOwner: (key, text, market) => notifyOwnerBotCouldNotApprove(key, text, market),
      });
      console.log("Automatic approval complete:", approval);
    } else {
      console.log("Automatic approval is paused (MARKET_AUTO_APPROVE_ENABLED=false); generated markets wait for the owner.");
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    client.release();
    await database.end();
  }
}

main().catch(async (error) => {
  console.error("Market proposal generator failed:", error instanceof Error ? error.message : "Unknown error");
  await database.end().catch(() => undefined);
  process.exitCode = 1;
});
