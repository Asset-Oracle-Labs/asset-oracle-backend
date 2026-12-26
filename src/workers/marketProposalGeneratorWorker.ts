import "dotenv/config";
import { matchCardSettings } from "../services/matchCardKeeper.js";
import { dismissReplacedCandidates } from "../services/matchCardStore.js";
import { REPLACED_SINGLE_SOURCES } from "../services/matchCardGenerator.js";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { initializeMarketGenerationStore } from "../services/marketGenerationStore.js";
import { generateNextMarketCandidate } from "../services/marketProposalGenerator.js";
import {
  CATEGORIES, categoryRunsForDay, expireRemovedTemplateCandidates, listPendingMarketCandidates, neverMadeTemplatesByCategory, planRetries,
  recordCategoryRun, reviewMarketCandidate, templatesEverMade,
} from "../services/marketGenerationStore.js";
import { loadCurrentTemplateKeys, TEMPLATES_FILE } from "../services/currentTemplates.js";
import { repositoryConfigJson } from "../services/networkConfig.js";
import { decideAutomatedMarketProposal } from "../services/marketStore.js";
import { autoApprovalEnabled, runAutoApproval } from "../services/marketAutoApproval.js";
import { notifyOwnerBotCouldNotApprove } from "../services/botAlerts.js";
import { generatorCategoryAt, isGeneratorRetryTime, lagosClock } from "./botSchedule.js";
import { captureConsole, saveGeneratorRunLog } from "../services/generatorRunLog.js";
import { describeCalls, flushProviderCallCounts, providerCallsToday } from "../services/providerCallCounter.js";
import { openMeteoRequestCount } from "../services/regionalProviders.js";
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

/**
 * Market types that have never made a market, by category (owner, 25 Dec 2026): a retry tries them too, so a type added
 * after its category's run today opens the same day. An unreadable list or database just leaves them for tomorrow.
 */
async function newTemplatesByCategory(): Promise<Map<string, string[]>> {
  try {
    const raw = repositoryConfigJson(TEMPLATES_FILE, NETWORK.name) ?? process.env.MARKET_GENERATION_TEMPLATES_JSON?.trim();
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Map();
    const templates = parsed.flatMap((item) => {
      const t = item as { id?: unknown; category?: unknown; discover?: unknown };
      return typeof t.id === "string" && typeof t.category === "string" ? [{ id: t.id, category: t.category, discover: Boolean(t.discover) }] : [];
    });
    const made = await templatesEverMade(templates.map((template) => template.id));
    const byCategory = neverMadeTemplatesByCategory(templates, made);
    for (const [category, ids] of byCategory) console.log(`New market types in ${category} not made yet: ${ids.join(", ")}.`);
    return byCategory;
  } catch (error) {
    console.error("Could not look for new market types:", error instanceof Error ? error.message : "Unknown error");
    return new Map();
  }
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
  // Everything this run prints is also kept in the database for 14 days (secrets blanked), so the reason a market
  // could not be made can be read without the host's log viewer (owner, 23 Dec 2026).
  const capture = captureConsole();
  const startedAt = new Date();
  const runTime = process.env.GENERATOR_RUN_TIME;
  const runKind = isGeneratorRetryTime(runTime, process.env) ? "retry" : generatorCategoryAt(runTime, process.env) ?? "rotation";
  try {
    const today = lagosClock().day;
    if (isGeneratorRetryTime(runTime, process.env)) {
      // Retry run (owner, 23 Dec 2026): only what could not be made earlier today, and any category whose run did not
      // finish. A category where everything worked is left alone, so this makes no provider calls for it.
      const plan = planRetries(CATEGORIES, await categoryRunsForDay(NETWORK.name, today), await newTemplatesByCategory());
      console.log(plan.length === 0
        ? `Retry run at ${runTime} (Lagos): every category's markets were made today; nothing to retry.`
        : `Retry run at ${runTime} (Lagos): ${plan.map((item) => `${item.category} (${item.only ? `${item.only.size} market type(s)` : "full run"})`).join(", ")}.`);
      let failures = 0;
      for (const item of plan) {
        try {
          const result = await generateNextMarketCandidate(item.category as MarketProposalInput["category"], item.only);
          console.log(`Retry for ${item.category} complete:`, result);
          await recordCategoryRun(NETWORK.name, today, item.category, result.failedTemplateIds);
        } catch (error) {
          failures++;
          console.error(`Retry for ${item.category} failed:`, error instanceof Error ? error.message : "Unknown error");
        }
      }
      if (failures > 0) process.exitCode = 1;
    } else {
      // Each run time has its own category (botSchedule.ts); a run at another time takes the next category in turn.
      const fixed = generatorCategoryAt(runTime, process.env) as MarketProposalInput["category"] | undefined;
      if (fixed) console.log(`Run at ${runTime} (Lagos): ${fixed}.`);
      const result = await generateNextMarketCandidate(fixed);
      console.log("Market proposal generation complete:", result);
      await recordCategoryRun(NETWORK.name, today, result.category, result.failedTemplateIds);
    }
    // Owner + bot model: generated markets are promoted and approved here (same checks as a person's promotion);
    // the lifecycle bot then publishes them. Anything that fails is left for the owner, with a Telegram alert.
    // MARKET_AUTO_APPROVE_ENABLED=false pauses this, and markets wait for the owner instead.
    // Candidates from market types the owner has removed are expired first, so they can never go live.
    const current = loadCurrentTemplateKeys();
    if (current) {
      const expired = await expireRemovedTemplateCandidates(current.map((template) => template.id));
      if (expired > 0) console.log(`Expired ${expired} waiting candidate(s) from removed market types.`);
    }
    // Match cards (owner, 26 Dec 2026): while they are on, each game's single sports markets are dismissed, not
    // published, so the game shows once, as its card. Markets already open run to the end as usual.
    if (matchCardSettings().contract) {
      const dismissed = await dismissReplacedCandidates(REPLACED_SINGLE_SOURCES);
      if (dismissed > 0) console.log(`Match cards replace single sports markets: dismissed ${dismissed} waiting candidate(s).`);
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
  } catch (error) {
    console.error("Market proposal generator failed:", error instanceof Error ? error.message : "Unknown error");
    throw error;
  } finally {
    if (openMeteoRequestCount() > 0) console.log(`Open-Meteo requests this run: ${openMeteoRequestCount()}.`);
    // The day's CoinGecko requests so far, by program and kind (owner, 24 Dec 2026), kept in the run record.
    console.log(describeCalls("CoinGecko", await providerCallsToday("coingecko")));
    capture.stop();
    await saveGeneratorRunLog({ network: NETWORK.name, startedAt, runTime, kind: runKind, lines: capture.lines })
      .catch((error) => console.error("Could not save the generator run log:", error instanceof Error ? error.message : "Unknown error"));
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    client.release();
    await flushProviderCallCounts();
    await database.end();
  }
}

main().catch(async (error) => {
  console.error("Market proposal generator failed:", error instanceof Error ? error.message : "Unknown error");
  await database.end().catch(() => undefined);
  process.exitCode = 1;
});
