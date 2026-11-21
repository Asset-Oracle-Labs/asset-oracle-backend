import "dotenv/config";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { DATA_FEEDS, type DataFeed } from "../services/dataFeedCatalog.js";
import { feedDue, feedNumber } from "../services/dataFeeds.js";
import { initializeDataFeedStore, loadFeedStates, pruneOldDataValues, recordDataAttempt, saveDataReading } from "../services/dataFeedStore.js";
import { fetchRuleEvidence, type RuleEvidence } from "../services/marketEvidenceCollector.js";
import { extractMetricValue } from "../services/marketEvidenceMetrics.js";
import { safeReason } from "../services/evidenceAttempts.js";
import type { MarketProposalInput } from "../services/marketValidation.js";

/**
 * Asset Oracle Data worker. Each run reads every feed that is due (see dataFeeds.ts for the timing) with the same
 * provider readers Markets and Verify use, and stores each value with its fingerprint. It exits at once unless
 * DATA_FEEDS_ENABLED=true, so it costs nothing (and uses no provider quota) until the owner switches it on.
 */
const LOCK_ID = NETWORK.name === "testnet" ? 4242195 : 4242195 + 100_000;
const RUN_BUDGET_MS = 4 * 60_000;

/** One provider answer can serve several feeds (a CoinGecko coin gives price, market cap and volume together). */
function readingKey(feed: DataFeed): string {
  return feed.sourceId === "coingecko" ? `coingecko:${feed.query.coinId}` : `${feed.sourceId}:${feed.metric}:${JSON.stringify(feed.query)}`;
}

async function readFeed(feed: DataFeed, observationTime: string, cache: Map<string, RuleEvidence>) {
  const key = readingKey(feed);
  let reading = cache.get(key);
  if (!reading) {
    const rule = {
      sourceId: feed.sourceId, metric: feed.metric, query: feed.query, observationTime,
      comparison: "ABOVE", targetValue: 0, description: `Asset Oracle Data feed ${feed.id}.`,
    } as unknown as MarketProposalInput["resolutionRule"];
    reading = await fetchRuleEvidence({ category: feed.ruleCategory, rule });
    cache.set(key, reading);
  }
  const value = feedNumber(feed.metric === reading.metric ? reading.normalizedValue : extractMetricValue(feed.sourceId, reading.rawData, feed.metric));
  if (value === null) throw new Error("The provider answered but gave no usable number for this feed.");
  const raw = reading.rawData as { historical_observation_time?: unknown } | null;
  const providerTime = typeof raw?.historical_observation_time === "string" ? raw.historical_observation_time : observationTime;
  return {
    feedId: feed.id, value, unit: feed.unit, provider: reading.provider, sourceUrl: reading.sourceUrl,
    observedAt: providerTime, retrievedAt: String(reading.retrievedAt), contentHash: reading.contentHash,
  };
}

async function main(): Promise<void> {
  if (process.env.DATA_FEEDS_ENABLED !== "true") {
    console.log("Asset Oracle Data is disabled (DATA_FEEDS_ENABLED is not true); nothing to do.");
    return;
  }
  await initializeDataFeedStore();
  const lockClient = await database.connect();
  const lock = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [LOCK_ID]);
  if (!lock.rows[0]?.locked) {
    lockClient.release();
    await database.end();
    console.log("Another Data worker is running; exiting.");
    return;
  }
  try {
    const startedAt = Date.now();
    const states = await loadFeedStates();
    const due = DATA_FEEDS.filter((feed) => feedDue(feed, states.get(feed.id), startedAt));
    // A minute in the past: provider readers refuse an observation time in the future.
    const observationTime = new Date(startedAt - 60_000).toISOString();
    const cache = new Map<string, RuleEvidence>();
    let saved = 0;
    let failed = 0;
    for (const feed of due) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      try {
        await saveDataReading(await readFeed(feed, observationTime, cache));
        saved++;
      } catch (error) {
        failed++;
        await recordDataAttempt(feed.id, safeReason(error));
      }
    }
    const pruned = await pruneOldDataValues();
    console.log("Asset Oracle Data run complete:", { due: due.length, saved, failed, pruned });
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    lockClient.release();
    await database.end();
  }
}

main().catch(async (error) => {
  console.error("Asset Oracle Data worker failed:", error instanceof Error ? error.message : "Unknown error");
  await database.end().catch(() => undefined);
  process.exitCode = 1;
});
