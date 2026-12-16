import { isThinMarketFeed, type DataFeed } from "./dataFeedCatalog.js";
import { feedQuality } from "./dataFeeds.js";
import { latestDataValues, type StoredDataValue } from "./dataFeedStore.js";

/**
 * How Asset Oracle Data feeds and readings are shown to callers. Shared by the developer API (/v1/data/feeds) and the
 * MCP connector's data tools, so an agent sees exactly what the API returns.
 */

export function publicFeed(feed: DataFeed, latest: StoredDataValue | undefined, now = Date.now()) {
  return {
    id: feed.id, name: feed.name, group: feed.group, unit: feed.unit, provider: feed.sourceId,
    latest: latest ? publicReading(latest) : null,
    quality: feedQuality(feed, latest, now, { thinMarket: isThinMarketFeed(feed) }),
  };
}

export function publicReading(value: StoredDataValue) {
  return {
    value: value.value, unit: value.unit, observedAt: value.observedAt, retrievedAt: value.retrievedAt,
    provider: value.provider, sourceUrl: value.sourceUrl, contentHash: value.contentHash,
    fingerprint: value.fingerprint, payload: value.payload,
  };
}

/** The latest value of every feed changes at most every few minutes: one read serves every request for 15 seconds. */
let latestCache: { expiresAt: number; value: Promise<Awaited<ReturnType<typeof latestDataValues>>> } | null = null;
export function cachedLatestDataValues() {
  const now = Date.now();
  if (!latestCache || latestCache.expiresAt <= now) {
    const value = latestDataValues();
    latestCache = { expiresAt: now + 15_000, value };
    value.catch(() => { latestCache = null; });
  }
  return latestCache.value;
}
