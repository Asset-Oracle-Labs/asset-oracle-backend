import test from "node:test";
import assert from "node:assert/strict";
import { keccak256, toBytes } from "viem";
import { DATA_FEEDS, findDataFeed } from "./dataFeedCatalog.js";
import { BLS_RETRY_MINUTES_WITHOUT_KEY, NGX_RETRY_MINUTES, RETRY_MINUTES, coinFeedValue, dataFingerprint, dataPayload, feedDue, feedNumber, parseHistoryRange, refreshMinutesFor } from "./dataFeeds.js";
import { selectProvidersForMarket } from "./marketProviderRouter.js";

test("feed IDs are unique, lowercase and URL-safe, and every feed's provider is allowed for its category", () => {
  const ids = DATA_FEEDS.map((feed) => feed.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const feed of DATA_FEEDS) {
    assert.match(feed.id, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(feed.name.length > 3);
    // IMF outlook feeds are data only (projections never settle a market); every other feed uses a market provider.
    if (feed.reader !== "imf-year") {
      assert.deepEqual(selectProvidersForMarket({ category: feed.ruleCategory, sourceId: feed.sourceId }), [feed.sourceId]);
    }
  }
  assert.equal(findDataFeed("btc-usd")?.query.coinId, "bitcoin");
  assert.equal(findDataFeed("usd-ngn")?.unit, "NGN");
  assert.equal(findDataFeed("wnt-usd"), undefined, "removed markets are not data feeds either");
});

test("refresh times: gentle defaults, owner overrides, never below 5 minutes", () => {
  assert.equal(refreshMinutesFor("coingecko", {}), 360);
  assert.equal(refreshMinutesFor("coingecko", { DATA_FEED_REFRESH_MINUTES_COINGECKO: "60" }), 60);
  assert.equal(refreshMinutesFor("coinmarketcap-rwa", { DATA_FEED_REFRESH_MINUTES_COINMARKETCAP_RWA: "1" }), 5);
  assert.equal(refreshMinutesFor("unknown", {}), 360);
});

test("a feed is due when never read, after its refresh time, or 30 minutes after a failure", () => {
  const feed = { sourceId: "defillama" };
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.equal(feedDue(feed, undefined, now, {}), true);
  assert.equal(feedDue(feed, { lastAttemptAt: now - 59 * 60_000, lastValueAt: now - 59 * 60_000, lastAttemptFailed: false }, now, {}), false);
  assert.equal(feedDue(feed, { lastAttemptAt: now - 60 * 60_000, lastValueAt: now - 60 * 60_000, lastAttemptFailed: false }, now, {}), true);
  assert.equal(feedDue(feed, { lastAttemptAt: now - (RETRY_MINUTES - 1) * 60_000, lastValueAt: null, lastAttemptFailed: true }, now, {}), false);
  assert.equal(feedDue(feed, { lastAttemptAt: now - RETRY_MINUTES * 60_000, lastValueAt: null, lastAttemptFailed: true }, now, {}), true);
});

test("numbers from provider values", () => {
  assert.equal(feedNumber(12.5), 12.5);
  assert.equal(feedNumber("1500"), 1500);
  assert.equal(feedNumber({ value: "3" }), 3);
  assert.equal(feedNumber(null), null);
  assert.equal(feedNumber("n/a"), null);
});

test("the fingerprint is the keccak-256 of the payload, and anyone can rebuild it", () => {
  const reading = {
    feedId: "btc-usd", value: 101234.5, unit: "USD", provider: "coingecko",
    sourceUrl: "https://api.coingecko.com/api/v3/coins/bitcoin/market_chart/range",
    observedAt: "2026-12-01T11:55:00Z", retrievedAt: "2026-12-01T11:59:01.123Z", contentHash: "AB".repeat(32),
  };
  const payload = dataPayload(reading);
  assert.equal(JSON.parse(payload).format, "asset-oracle-data-v1");
  assert.equal(JSON.parse(payload).contentHash, "ab".repeat(32));
  assert.equal(dataFingerprint(reading), keccak256(toBytes(payload)));
  assert.notEqual(dataFingerprint(reading), dataFingerprint({ ...reading, value: 101234.6 }));
});

test("history ranges: last 7 days by default, checked dates, capped size", () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  const def = parseHistoryRange({}, now);
  assert.ok(def.ok && def.from.toISOString() === "2026-12-01T00:00:00.000Z" && def.limit === 500);
  const capped = parseHistoryRange({ limit: "5000" }, now);
  assert.ok(capped.ok && capped.limit === 1000);
  assert.equal(parseHistoryRange({ from: "yesterday" }, now).ok, false);
  assert.equal(parseHistoryRange({ from: "2026-12-09T00:00:00Z", to: "2026-12-08T00:00:00Z" }, now).ok, false);
  assert.equal(parseHistoryRange({ limit: "0" }, now).ok, false);
});

test("economics feeds: FRED, World Bank and IMF readers, each with its own reader and refresh time", () => {
  assert.equal(findDataFeed("us-10y-treasury-yield")?.query.seriesId, "DGS10");
  assert.equal(findDataFeed("ng-gdp-growth-annual")?.reader, "world-bank-latest");
  assert.equal(findDataFeed("imf-ng-inflation")?.query.indicator, "PCPIPCH");
  for (const feed of DATA_FEEDS.filter((item) => item.sourceId === "imf")) assert.equal(feed.reader, "imf-year");
  assert.equal(refreshMinutesFor("world-bank", {}), 1440);
  assert.equal(refreshMinutesFor("imf", {}), 1440);
});

test("feed quality: ok, caution for thin markets, stale when not read on time, no_data before the first reading", async () => {
  const { feedQuality } = await import("./dataFeeds.js");
  const now = Date.parse("2026-12-02T12:00:00Z");
  const at = (minutesAgo: number) => ({ retrievedAt: new Date(now - minutesAgo * 60_000).toISOString() });
  const btc = { sourceId: "coingecko", group: "Crypto prices" }; // read every 360 minutes
  assert.equal(feedQuality(btc, at(30), now, { thinMarket: false, env: {} }).level, "ok");
  assert.deepEqual(feedQuality(btc, at(30), now, { thinMarket: false, env: {} }).flags, ["single_source"]);
  const stale = feedQuality(btc, at(800), now, { thinMarket: false, env: {} });
  assert.equal(stale.level, "stale");
  assert.ok(stale.flags.includes("stale"));
  assert.equal(stale.ageMinutes, 800);
  const shalom = feedQuality({ sourceId: "assetclaw", group: "Regional tokens" }, at(20), now, { thinMarket: true, env: {} });
  assert.equal(shalom.level, "caution");
  assert.deepEqual(shalom.flags, ["thin_market", "single_source"]);
  assert.equal(feedQuality(btc, undefined, now, { thinMarket: false, env: {} }).level, "no_data");
});

test("a failed BLS feed waits 6 hours without a BLS key, and 30 minutes with one", () => {
  const feed = { sourceId: "bls" };
  const now = Date.parse("2026-12-01T12:00:00Z");
  const failed = (minutesAgo: number) => ({ lastAttemptAt: now - minutesAgo * 60_000, lastValueAt: null, lastAttemptFailed: true });
  assert.equal(feedDue(feed, failed(RETRY_MINUTES), now, {}), false);
  assert.equal(feedDue(feed, failed(BLS_RETRY_MINUTES_WITHOUT_KEY - 1), now, {}), false);
  assert.equal(feedDue(feed, failed(BLS_RETRY_MINUTES_WITHOUT_KEY), now, {}), true);
  assert.equal(feedDue(feed, failed(RETRY_MINUTES), now, { BLS_API_KEY: "key" }), true);
});

test("a CoinGecko feed reads its figure from the one request for every coin", () => {
  const row = { currentPrice: 1.001, marketCap: 2_000_000, totalVolume: 50_000 };
  assert.equal(coinFeedValue("market_data.current_price.usd", row), 1.001);
  assert.equal(coinFeedValue("market_data.market_cap.usd", row), 2_000_000);
  assert.equal(coinFeedValue("market_data.total_volume.usd", row), 50_000);
  assert.equal(coinFeedValue("market_data.circulating_supply.usd", row), null);
  assert.equal(coinFeedValue("market_data.total_volume.usd", { ...row, totalVolume: null }), null);
  // Every CoinGecko feed in the catalogue is one the single request can serve.
  for (const feed of DATA_FEEDS.filter((item) => item.sourceId === "coingecko")) {
    assert.notEqual(coinFeedValue(feed.metric, row), null, feed.id);
  }
});

test("a successful read that stored nothing new still counts: an unchanged feed waits its refresh time", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  const fred = { sourceId: "fred" }; // checked every 60 minutes
  // The stored value is a month old (a monthly figure), but the provider was checked 10 minutes ago.
  assert.equal(feedDue(fred, { lastAttemptAt: now - 10 * 60_000, lastValueAt: now - 30 * 86_400_000, lastAttemptFailed: false }, now, {}), false);
  assert.equal(feedDue(fred, { lastAttemptAt: now - 60 * 60_000, lastValueAt: now - 30 * 86_400_000, lastAttemptFailed: false }, now, {}), true);
});

test("feed quality counts the last successful check, so a monthly figure is not stale between releases", async () => {
  const { feedQuality } = await import("./dataFeeds.js");
  const now = Date.parse("2026-12-28T12:00:00Z");
  const fred = { sourceId: "fred", group: "US economic releases" };
  const monthOld = new Date(now - 20 * 86_400_000).toISOString();
  assert.equal(feedQuality(fred, { retrievedAt: monthOld, checkedAt: new Date(now - 30 * 60_000).toISOString() }, now, { thinMarket: false, env: {} }).level, "ok");
  assert.equal(feedQuality(fred, { retrievedAt: monthOld, checkedAt: null }, now, { thinMarket: false, env: {} }).level, "stale");
});

test("a failed NGX close waits 3 hours (the free plan's calls are shared with Markets)", () => {
  const now = Date.parse("2026-12-28T16:00:00Z");
  const ngx = { sourceId: "ngnmarket" };
  const failed = (minutesAgo: number) => ({ lastAttemptAt: now - minutesAgo * 60_000, lastValueAt: null, lastAttemptFailed: true });
  assert.equal(feedDue(ngx, failed(NGX_RETRY_MINUTES - 1), now, {}), false);
  assert.equal(feedDue(ngx, failed(NGX_RETRY_MINUTES), now, {}), true);
  assert.equal(refreshMinutesFor("ngnmarket", {}), 1440);
});
