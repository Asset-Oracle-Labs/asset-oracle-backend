import { isValidatorDecidedSource } from "../services/validatorDecided.js";
import "dotenv/config";
import { getEnabledEvmChains } from "../config/chainRegistry.js";
import { readActionableVerifyQuestion } from "./verifyVoteEligibility.js";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { MAX_PUBLISHED_MARKETS, initializeMarketStore, listPublishedMarkets, listPublishedMarketsForChain } from "../services/marketStore.js";
import { getMarketDataProviderCooldown, initializeMarketEvidenceStore, setMarketDataProviderCooldown } from "../services/marketEvidenceStore.js";
import { ProviderRateLimitError } from "../services/dataProviders.js";
import { collectMarketEvidence } from "../services/marketEvidenceCollector.js";
import {
  getResolutionRecommendation,
  isRecommendationAlignedWithObservationTime,
  initializeMarketResolutionVerificationStore,
  saveResolutionRecommendation,
} from "../services/marketResolutionVerification.js";
import { buildDecideDigest, buildVoteDigest, officialSourceUrl, voteByMs, type DecideItem, type VoteItem } from "../services/botDigests.js";
import { unclaimedKeys } from "../services/telegramNotifier.js";
import { buildManualCheckDigest, buildUnchangedRefundDigest } from "../services/evidenceAlerts.js";
import { VERIFY_VOTING_WINDOW_MS, isResolutionStillUseful, shouldAskForManualCheck } from "./resolutionPolicy.js";
import { sendDigestOnce } from "../services/botAlerts.js";
import { proposalsNeedingNoResult, proposalsNeedingNoResultByChain } from "../services/marketNoResult.js";
import { ensureSchema } from "../services/schemaSetup.js";
import { flushProviderCallCounts } from "../services/providerCallCounter.js";

// Keep the historical testnet lock; derive a separate lock for every other chain.
const LOCK_ID = NETWORK.name === "testnet" ? 4_442_183 : NETWORK.chainId * 1000 + 2_183;
const MAX_MARKETS_PER_RUN = Math.max(1, Math.min(100, Number(process.env.MARKET_RESOLUTION_MAX_PER_RUN) || 30));
const MAX_EVIDENCE_AGE_MS = Math.max(60_000, Number(process.env.MARKET_RESOLUTION_MAX_EVIDENCE_AGE_MS) || 15 * 60_000);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requestedMarketIds(): Set<string> | null {
  const raw = process.env.MARKET_RESOLUTION_MARKET_IDS?.trim();
  if (!raw) {
    if (process.env.MARKET_RESOLUTION_REQUIRE_TARGET_IDS === "true") {
      throw new Error("Target market IDs are required for this manual verification run.");
    }
    return null;
  }
  const values = raw.split(",").map((value) => value.trim());
  if (values.length < 1 || values.length > 10 || values.some((value) => !UUID_PATTERN.test(value))) {
    throw new Error("MARKET_RESOLUTION_MARKET_IDS must contain 1 to 10 comma-separated UUIDs.");
  }
  const ids = new Set(values.map((value) => value.toLowerCase()));
  if (ids.size !== values.length) throw new Error("MARKET_RESOLUTION_MARKET_IDS contains duplicate IDs.");
  return ids;
}

async function main(): Promise<void> {
  if (process.env.MARKET_RESOLUTION_VERIFICATION_WORKER_ENABLED !== "true") {
    console.log("Market resolution verification worker is disabled. No provider calls or transactions were made.");
    return;
  }
  const targetIds = requestedMarketIds();
  await initializeMarketStore();
  // Table changes run only when their code changed (see services/schemaSetup.ts): this worker starts every 5 minutes.
  await ensureSchema("market-evidence-store", initializeMarketEvidenceStore);
  await ensureSchema("market-resolution-verification-store", initializeMarketResolutionVerificationStore);

  const lockClient = await database.connect();
  const lock = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [LOCK_ID]);
  if (!lock.rows[0]?.locked) {
    lockClient.release();
    await database.end();
    console.log("Another resolution verification worker is running; exiting.");
    return;
  }

  try {
    const now = Date.now();
    // Every published market, not only the newest 100, so older markets past their deadline are still checked.
    const enabledChains = getEnabledEvmChains().filter((chain) => Boolean(chain.contracts.marketManager) || chain.chainId === NETWORK.chainId);
    const publishedByChain = NETWORK.name === "testnet"
      ? [await listPublishedMarkets({ limit: MAX_PUBLISHED_MARKETS })]
      : await Promise.all(enabledChains.map((chain) => listPublishedMarketsForChain({ chainId: chain.chainId, limit: MAX_PUBLISHED_MARKETS })));
    const allDueMarkets = publishedByChain.flat()
      .filter((market) => Date.parse(market.resolvesAt) <= now && market.onchainMarketId && market.onchainTxHash)
      // Markets long past their vote deadline are left alone, so they never crowd out current ones.
      .filter((market) => targetIds !== null || isResolutionStillUseful(Date.parse(market.closesAt), now))
      .sort((a, b) => Date.parse(a.resolvesAt) - Date.parse(b.resolvesAt));
    // Markets that closed as refundable (one side or nobody staked) or were cancelled need no result: no vote table,
    // no "research by hand" alert. A targeted run still checks exactly what was asked for.
    const noResult = targetIds ? new Set<string>() : NETWORK.name === "testnet"
      ? await proposalsNeedingNoResult(allDueMarkets)
      : await proposalsNeedingNoResultByChain(allDueMarkets);
    if (noResult.size > 0) console.log(`${noResult.size} market(s) need no result (refundable or cancelled); skipped.`);
    const scopeKey = (market: { id: string; onchainChainId?: number | null; onchainManagerAddress?: string | null }) => String(market.onchainChainId) + ":" + String(market.onchainManagerAddress || "").toLowerCase() + ":" + market.id;
    let dueMarkets = allDueMarkets.filter((market) => !noResult.has(scopeKey(market)));
    if (targetIds) {
      const dueById = new Map<string, (typeof allDueMarkets)[number]>();
      for (const market of allDueMarkets) {
        const id = market.id.toLowerCase();
        if (dueById.has(id)) throw new Error(`Targeted proposal ${id} is published on multiple chains; target a single-chain worker run instead.`);
        dueById.set(id, market);
      }
      const missingIds = [...targetIds].filter((id) => !dueById.has(id));
      if (missingIds.length) {
        throw new Error(`Target market IDs are not published, not due, or missing on-chain metadata: ${missingIds.join(", ")}. No recommendations were changed.`);
      }
      dueMarkets = [...targetIds].map((id) => dueById.get(id)!);
    }
    // Markets that already have a recommendation are skipped below without using one of the run's slots.
    console.log(targetIds
      ? `Targeted verification run restricted to ${dueMarkets.length} explicitly requested market(s).`
      : `Scheduled verification run selected up to ${MAX_MARKETS_PER_RUN} due market(s).`);

    // Recommendations prepared in this run are announced to the validators as one table at the end.
    const voteRows: Array<VoteItem & { key: string }> = [];
    const manualRows: Array<{ key: string; question: string }> = [];
    const unchangedRows: Array<{ key: string; question: string; value: number }> = [];
    const decideRows: Array<DecideItem & { key: string }> = [];
    // Validator-decided markets not announced yet; the on-chain check runs only for these.
    const undecidedFresh = targetIds ? new Set<string>() : await unclaimedKeys(
      dueMarkets.filter((market) => isValidatorDecidedSource(market.resolutionRule.sourceId)).map((market) => `validator-decide:${scopeKey(market)}`),
      "validators",
    );
    let proposed = 0;
    let skipped = 0;
    let failed = 0;
    let attempts = 0;
    // Validator-decided markets are under Review & vote once their Verify question is open, with no prepared result,
    // so the validators are told about them here (once each, only while the vote is open on-chain).
    for (const market of dueMarkets) {
      if (targetIds || !isValidatorDecidedSource(market.resolutionRule.sourceId)) continue;
      const key = scopeKey(market);
      if (!undecidedFresh.has(`validator-decide:${key}`)) continue;
      const chainId = Number(market.onchainChainId);
      const managerAddress = market.onchainManagerAddress;
      if (!Number.isSafeInteger(chainId) || chainId <= 0 || !managerAddress || !market.onchainMarketId) continue;
      try {
        const activeQuestion = await readActionableVerifyQuestion({ chainId, managerAddress, marketId: String(market.onchainMarketId) });
        if (!activeQuestion) continue;
        decideRows.push({
          key,
          marketId: String(market.onchainMarketId),
          question: market.question.replace(/[<>&]/g, ""),
          voteByMs: voteByMs(Number(activeQuestion.askedAt) * 1000, VERIFY_VOTING_WINDOW_MS),
          officialUrl: officialSourceUrl(market.resolutionRule.query),
        });
      } catch (error) {
        console.error(`Could not check the Verify vote for validator-decided market ${market.onchainMarketId}:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
    for (const market of dueMarkets) {
      if (!targetIds && attempts >= MAX_MARKETS_PER_RUN) break;
      const provider = market.resolutionRule.sourceId.trim().toLowerCase();
      // Validators decide these from the official source; there is no provider to read (announced above).
      if (isValidatorDecidedSource(provider)) {
        skipped++;
        continue;
      }
      try {
        const chainId = Number(market.onchainChainId);
        const managerAddress = market.onchainManagerAddress;
        if (!Number.isSafeInteger(chainId) || chainId <= 0 || !managerAddress || !market.onchainMarketId) {
          throw new Error("Published market is missing its chain, manager or on-chain market ID; resolution was skipped.");
        }
        // The database can lag or contain a publication whose close transaction never completed.
        // Never prepare a validator alert unless the manager is CLOSED and its linked Verify question is VOTING now.
        const activeQuestion = await readActionableVerifyQuestion({
          chainId, managerAddress, marketId: String(market.onchainMarketId),
        });
        if (!activeQuestion) {
          skipped++;
          console.log(`Skipping market ${market.onchainMarketId}: no active on-chain Verify vote is available.`);
          continue;
        }
        const existingRecommendation = await getResolutionRecommendation(market.id, chainId, managerAddress);
        if (existingRecommendation && await isRecommendationAlignedWithObservationTime(
          market.id, provider, market.resolutionRule.observationTime, chainId, managerAddress,
        )) {
          skipped++;
          continue;
        }
        if (existingRecommendation) {
          console.log(
            `Revalidating historical recommendation for market ${market.onchainMarketId}; ` +
            `stored evidence does not prove alignment with observation time ${market.resolutionRule.observationTime}.`,
          );
        }
        attempts++;
        const cooldownUntil = await getMarketDataProviderCooldown(provider);
        if (cooldownUntil) {
          skipped++;
          console.log(`Skipping market ${market.onchainMarketId}: ${provider} is rate-limited until ${cooldownUntil}.`);
          continue;
        }
        // Only the response collected by this run may be used. Never fall back
        // to an older evidence row when a provider call did not produce a record.
        const { evidence } = await collectMarketEvidence(market.id);
        const evidenceAge = Date.now() - Date.parse(evidence.retrievedAt);
        if (!Number.isFinite(evidenceAge) || evidenceAge < 0 || evidenceAge > MAX_EVIDENCE_AGE_MS) {
          throw new Error("Provider evidence is stale or has an invalid retrieval timestamp; no recommendation was prepared.");
        }
        if (evidence.metric !== market.resolutionRule.metric) {
          throw new Error("Stored evidence metric does not match the market's configured resolution metric.");
        }
        // "Up or down since it opened" markets that did not move at all: neither side won, so the validators refund it.
        const observed = Number(evidence.normalizedValue);
        if ((market.resolutionRule as { refundIfUnchanged?: boolean }).refundIfUnchanged && observed === market.resolutionRule.targetValue) {
          unchangedRows.push({ key: String(market.onchainChainId) + ":" + String(market.onchainManagerAddress || "").toLowerCase() + ":" + market.id, question: market.question.replace(/[<>&]/g, ""), value: observed });
          skipped++;
          console.log(`Market ${market.onchainMarketId} is unchanged at ${observed}; validators are asked to refund it (INVALID).`);
          continue;
        }
        const recommendation = await saveResolutionRecommendation({
          proposalId: market.id,
          chainId,
          managerAddress,
          marketId: String(market.onchainMarketId),
          evidence,
          comparison: market.resolutionRule.comparison,
          targetValue: market.resolutionRule.targetValue,
        });
        proposed++;
        console.log(
          `Prepared ${recommendation.proposedOutcome} recommendation for market ${market.onchainMarketId}; ` +
          `provider=${recommendation.provider}, value=${recommendation.observedValue}, evidence=${recommendation.evidenceHash}. ` +
          "Human validators must independently vote; this worker never submits votes or finalizes markets.",
        );
        voteRows.push({
          key: String(market.onchainChainId) + ":" + String(market.onchainManagerAddress || "").toLowerCase() + ":" + market.id,
          marketId: market.onchainMarketId ?? "?",
          chainId,
          managerAddress,
          question: market.question.replace(/[<>&]/g, ""),
          outcome: recommendation.proposedOutcome,
          provider: recommendation.provider,
          observedValue: recommendation.observedValue,
          targetValue: market.resolutionRule.targetValue,
          comparison: market.resolutionRule.comparison,
          voteByMs: voteByMs(Number(activeQuestion.askedAt) * 1000, VERIFY_VOTING_WINDOW_MS),
        });
      } catch (error) {
        if (error instanceof ProviderRateLimitError) {
          await setMarketDataProviderCooldown(provider, 30, error.message);
          skipped++;
          console.warn(`${provider} rate limit reached. Provider-wide cooldown set for 30 minutes; remaining ${provider} markets will be skipped.`);
          continue;
        }
        failed++;
        console.error(`Resolution evidence failed for market ${market.onchainMarketId}:`, error instanceof Error ? error.message : "Unknown error");
        // Still no usable provider result some time after the market's time: validators research by hand.
        if (shouldAskForManualCheck(Date.parse(market.resolvesAt))) {
          manualRows.push({ key: String(market.onchainChainId) + ":" + String(market.onchainManagerAddress || "").toLowerCase() + ":" + market.id, question: market.question.replace(/[<>&]/g, "") });
        }
      }
    }
    // Scheduled runs only (a targeted manual run announces nothing). Each market is announced at most once,
    // and a failed alert never affects the recommendations.
    if (!targetIds) {
      await sendDigestOnce(voteRows, (item) => `recommendation:${item.key}`, buildVoteDigest, "validators")
        .catch((error) => console.error("Could not send the validator vote table:", error instanceof Error ? error.message : "Unknown error"));
    }
    if (!targetIds && unchangedRows.length > 0) {
      await sendDigestOnce(
        unchangedRows,
        (item) => `resolution-unchanged:${item.key}`,
        (group) => buildUnchangedRefundDigest(group.map((item) => ({ question: item.question, value: item.value }))),
        "validators",
      ).catch((error) => console.error("Could not send the unchanged-market alert:", error instanceof Error ? error.message : "Unknown error"));
    }
    if (!targetIds && decideRows.length > 0) {
      await sendDigestOnce(decideRows, (item) => `validator-decide:${item.key}`, buildDecideDigest, "validators")
        .catch((error) => console.error("Could not send the validator-decided market alert:", error instanceof Error ? error.message : "Unknown error"));
    }
    if (!targetIds && manualRows.length > 0) {
      await sendDigestOnce(
        manualRows,
        (item) => `resolution-manual:${item.key}`,
        (group) => buildManualCheckDigest(group.map((item) => ({ question: item.question }))),
        "admin",
      ).catch((error) => console.error("Could not send the manual-check alert:", error instanceof Error ? error.message : "Unknown error"));
    }
    console.log(`Resolution verification run: ${proposed} recommendations prepared, ${skipped} already prepared, ${failed} failed.`);
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    lockClient.release();
    await flushProviderCallCounts();
    await database.end();
  }
}

main().catch(async (error) => {
  console.error("Market resolution verification worker stopped:", error instanceof Error ? error.message : "Unknown error");
  await database.end().catch(() => undefined);
  process.exitCode = 1;
});
