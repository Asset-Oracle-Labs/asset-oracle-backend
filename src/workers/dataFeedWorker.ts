import "dotenv/config";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { DATA_FEEDS, type DataFeed } from "../services/dataFeedCatalog.js";
import { feedDue, feedNumber, type DataReading } from "../services/dataFeeds.js";
import { deleteMisdatedFredReadings, initializeDataFeedStore, loadFeedStates, pruneOldDataValues, recordDataAttempt, saveDataReading, saveSportResult } from "../services/dataFeedStore.js";
import { footballDataMatchesBetween } from "../services/footballDataProvider.js";
import { FOOTBALL_DATA_COMPETITION_CODES } from "../services/footballDataMatches.js";
import { nbaGamesOnDate } from "../services/nbaProvider.js";
import { nflGamesOnDate } from "../services/nflProvider.js";
import { footballResult, nbaResult, nflResult, resultDates, type SportResult } from "../services/dataSportsResults.js";
import { fetchRuleEvidence, type RuleEvidence } from "../services/marketEvidenceCollector.js";
import { extractMetricValue } from "../services/marketEvidenceMetrics.js";
import { safeReason } from "../services/evidenceAttempts.js";
import type { MarketProposalInput } from "../services/marketValidation.js";
import { imfDataMapper } from "../services/dataProviders.js";
import { imfYearDated } from "../services/economicsData.js";
import { fetchCoinMarketsSnapshot, type CoinMarketsSnapshot } from "../services/coingeckoBulk.js";
import { coinFeedValue } from "../services/dataFeeds.js";
import { ngxReadWindowOpen, readFredFeed, readNgxFeed } from "../services/dataFeedReaders.js";
import { describeCalls, flushProviderCallCounts, providerCallsToday } from "../services/providerCallCounter.js";

/**
 * Asset Oracle Data worker. Each run reads every feed that is due (see dataFeeds.ts for the timing) with the same
 * provider readers Markets and Verify use, and stores each value with its fingerprint. It exits at once unless
 * DATA_FEEDS_ENABLED=true, so it costs nothing (and uses no provider quota) until the owner switches it on.
 */
const LOCK_ID = NETWORK.name === "testnet" ? 4242195 : 4242195 + 100_000;
const RUN_BUDGET_MS = 4 * 60_000;

/** One provider answer can serve several feeds (a CoinGecko coin gives price, market cap and volume together). */
function readingKey(feed: DataFeed): string {
  if (feed.sourceId === "coingecko") return `coingecko:${feed.query.coinId}`;
  // One AssetClaw token answer gives its price, volume, liquidity and holders together.
  if (feed.sourceId === "assetclaw") return `assetclaw:${feed.query.tokenAddress}`;
  return `${feed.sourceId}:${feed.metric}:${JSON.stringify(feed.query)}`;
}

/**
 * An IMF outlook feed: this year's World Economic Outlook figure (a projection until the year is over). The IMF is not
 * a market provider, so it is read here directly instead of through the market evidence readers, which refused it.
 */
async function readImfYearFeed(feed: DataFeed, nowMs = Date.now()): Promise<DataReading> {
  const indicator = String(feed.query.indicator ?? "");
  const country = String(feed.query.country ?? "");
  const reading = await imfDataMapper(indicator, country);
  const dated = imfYearDated(reading.data, indicator, country, new Date(nowMs).getUTCFullYear());
  if (!dated) throw new Error("The IMF answered but gave no figure for this year.");
  return {
    feedId: feed.id, value: dated.value, unit: feed.unit, provider: reading.provider, sourceUrl: reading.sourceUrl,
    observedAt: dated.observedAt, retrievedAt: reading.retrievedAt, contentHash: reading.contentHash,
  };
}

/**
 * Owner, 24 Dec 2026 (CoinGecko: 80% of the month's free credits used): every CoinGecko feed due in a run is read with
 * ONE request (/coins/markets for all their coins, which gives price, market cap and 24-hour volume together), instead
 * of one request per coin. A coin missing from that answer is read on its own, as before. These feeds are Asset
 * Oracle Data only; no market is settled from them.
 */
async function readCoinGeckoBatch(due: readonly DataFeed[]): Promise<CoinMarketsSnapshot | null> {
  const coins = [...new Set(due.filter((feed) => feed.sourceId === "coingecko" && !feed.monthly && !feed.reader &&
    String(feed.query.vsCurrency ?? "usd").toLowerCase() === "usd").map((feed) => String(feed.query.coinId ?? "").toLowerCase()).filter(Boolean))];
  if (coins.length === 0) return null;
  try {
    return await fetchCoinMarketsSnapshot(coins.slice(0, 100), "usd", { caller: "data-feeds" });
  } catch (error) {
    console.warn("Asset Oracle Data: one CoinGecko request for every coin failed; reading each coin on its own.", safeReason(error));
    return null;
  }
}

function readingFromBatch(feed: DataFeed, batch: CoinMarketsSnapshot | null, observationTime: string): DataReading | null {
  if (!batch || feed.sourceId !== "coingecko" || String(feed.query.vsCurrency ?? "usd").toLowerCase() !== "usd") return null;
  const row = batch.rows.get(String(feed.query.coinId ?? "").toLowerCase());
  const value = row ? coinFeedValue(feed.metric, row) : null;
  if (value === null) return null;
  return {
    feedId: feed.id, value, unit: feed.unit, provider: "coingecko", sourceUrl: batch.sourceUrl,
    observedAt: observationTime, retrievedAt: batch.retrievedAt, contentHash: batch.contentHash,
  };
}

/** Most feeds give one reading per read; a FRED feed gives its newest few observations (see readFredFeed). */
async function readFeedAll(feed: DataFeed, observationTime: string, cache: Map<string, RuleEvidence>, batch: CoinMarketsSnapshot | null): Promise<DataReading[]> {
  if (feed.reader === "fred") return readFredFeed(feed);
  return [await readFeed(feed, observationTime, cache, batch)];
}

async function readFeed(feed: DataFeed, observationTime: string, cache: Map<string, RuleEvidence>, batch: CoinMarketsSnapshot | null = null): Promise<DataReading> {
  if (feed.reader === "ngx-close") return readNgxFeed(feed);
  if (feed.reader === "imf-year") return readImfYearFeed(feed);
  const fromBatch = readingFromBatch(feed, batch, observationTime);
  if (fromBatch) return fromBatch;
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

/**
 * Final results of yesterday's and today's games (UTC). Football: one request for every covered competition.
 * NBA and NFL: one request per date. Each sport has its own refresh time (dataFeeds.ts), tracked like a feed.
 */
async function collectSportsResults(states: Awaited<ReturnType<typeof loadFeedStates>>, now: number) {
  const [yesterday, today] = resultDates(now);
  const sources: Array<{ key: string; sourceId: string; read: () => Promise<SportResult[]> }> = [
    {
      key: "sports:football", sourceId: "football-data",
      read: async () => {
        const answer = await footballDataMatchesBetween(FOOTBALL_DATA_COMPETITION_CODES, yesterday, today);
        return (answer.data.matches ?? []).flatMap((raw) => footballResult(raw, answer) ?? []);
      },
    },
    {
      key: "sports:nba", sourceId: "api-nba",
      read: async () => {
        const results: SportResult[] = [];
        for (const date of [yesterday, today]) {
          const answer = await nbaGamesOnDate(date);
          results.push(...(answer.data.response ?? []).flatMap((raw) => nbaResult(raw, answer) ?? []));
        }
        return results;
      },
    },
    {
      key: "sports:nfl", sourceId: "api-american-football",
      read: async () => {
        const results: SportResult[] = [];
        for (const date of [yesterday, today]) {
          const answer = await nflGamesOnDate(date);
          results.push(...(answer.data.response ?? []).flatMap((raw) => nflResult(raw, answer) ?? []));
        }
        return results;
      },
    },
  ];
  const summary: Record<string, number | string> = {};
  for (const source of sources) {
    if (!feedDue({ sourceId: source.sourceId }, states.get(source.key), now)) continue;
    try {
      let added = 0;
      for (const result of await source.read()) if (await saveSportResult(result)) added++;
      await recordDataAttempt(source.key, null);
      summary[source.key] = added;
    } catch (error) {
      await recordDataAttempt(source.key, safeReason(error));
      summary[source.key] = "failed";
    }
  }
  return summary;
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
    const misdated = await deleteMisdatedFredReadings(DATA_FEEDS.filter((feed) => feed.reader === "fred").map((feed) => feed.id));
    if (misdated > 0) console.log(`Asset Oracle Data: removed ${misdated} FRED readings stamped with their read time instead of their date.`);
    const states = await loadFeedStates();
    // NGX index feeds wait until the session's close is final (they would otherwise read an intraday value).
    const due = DATA_FEEDS.filter((feed) => feedDue(feed, states.get(feed.id), startedAt) &&
      (feed.reader !== "ngx-close" || ngxReadWindowOpen(startedAt)));
    // A minute in the past: provider readers refuse an observation time in the future.
    const observationTime = new Date(startedAt - 60_000).toISOString();
    const cache = new Map<string, RuleEvidence>();
    const coingeckoBatch = await readCoinGeckoBatch(due);
    let saved = 0;
    let failed = 0;
    for (const feed of due) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      try {
        // Oldest first, so the newest reading is the last one stored and its success is what the feed's state records.
        for (const reading of (await readFeedAll(feed, observationTime, cache, coingeckoBatch)).reverse()) await saveDataReading(reading);
        saved++;
      } catch (error) {
        failed++;
        await recordDataAttempt(feed.id, safeReason(error));
      }
    }
    const sports = await collectSportsResults(states, startedAt);
    const pruned = await pruneOldDataValues();
    console.log("Asset Oracle Data run complete:", { due: due.length, saved, failed, sports, pruned });
    if (due.some((feed) => feed.sourceId === "coingecko")) console.log(describeCalls("CoinGecko", await providerCallsToday("coingecko")));
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    lockClient.release();
    await flushProviderCallCounts();
    await database.end();
  }
}

main().catch(async (error) => {
  console.error("Asset Oracle Data worker failed:", error instanceof Error ? error.message : "Unknown error");
  await database.end().catch(() => undefined);
  process.exitCode = 1;
});
