import { strict as assert } from "node:assert";
import test from "node:test";
import { coingeckoSeries, coingeckoVsCurrency, dayTrendFromSparkline, feedForMarket, parseTrendRequest, thin, trendFromCoinGecko, trendFromReadings } from "./marketTrends.js";
import type { DataFeed } from "./dataFeedCatalog.js";

test("each market draws its own series", () => {
  assert.equal(coingeckoSeries("market_data.current_price.usd"), "prices");
  assert.equal(coingeckoSeries("market_data.total_volume.usd"), "total_volumes");
  assert.equal(coingeckoSeries("market_data.market_cap.usd"), "market_caps");
  assert.equal(coingeckoSeries("market_data.circulating_supply.usd"), "supply");
});

test("a CoinGecko day becomes a chart and a 24-hour change", () => {
  const body = { prices: [[1, 1], [2, 1], [3, 1]], market_caps: [[1, 100], [2, 105], [3, 110]], total_volumes: [[1, 50], [2, 40], [3, 60]] };
  assert.deepEqual(trendFromCoinGecko(body, "market_data.total_volume.usd"), { trend: [50, 40, 60], change24h: 20 });
  assert.deepEqual(trendFromCoinGecko(body, "market_data.circulating_supply.usd"), { trend: [100, 105, 110], change24h: 10 });
  assert.equal(trendFromCoinGecko({ prices: [[1, 1]] }, "x"), null);
});

test("long series are thinned to about 48 points ending on the latest", () => {
  const values = Array.from({ length: 288 }, (_, i) => i + 1);
  const thinned = thin(values);
  assert.ok(thinned.length <= 48);
  assert.equal(thinned.at(-1), 288);
});

test("only well-formed requests are accepted", () => {
  assert.deepEqual(parseTrendRequest({ source: "coingecko", coinId: "tether", metric: "market_data.total_volume.usd" }), { source: "coingecko", coinId: "tether", metric: "market_data.total_volume.usd" });
  assert.deepEqual(parseTrendRequest({ source: "assetclaw", token: "0xEc6943BB984AED25eC96986898721a7f8aB6212E" }), { source: "assetclaw", token: "0xec6943bb984aed25ec96986898721a7f8ab6212e" });
  assert.equal(parseTrendRequest({ source: "coingecko", coinId: "../x" }), null);
  assert.equal(parseTrendRequest({ source: "other" }), null);
});

test("a market priced in BTC, ETH or gold gets the chart in that unit; anything else in US dollars", () => {
  assert.equal(coingeckoVsCurrency("market_data.current_price.usd"), "usd");
  assert.equal(coingeckoVsCurrency("market_data.current_price.btc"), "btc");
  assert.equal(coingeckoVsCurrency("market_data.current_price.eth"), "eth");
  assert.equal(coingeckoVsCurrency("market_data.current_price.xau"), "xau");
  assert.equal(coingeckoVsCurrency("market_data.average_price_24h.usd"), "usd");
  assert.equal(coingeckoVsCurrency("market_data.current_price.abc"), "usd");
});

const FEEDS: DataFeed[] = [
  { id: "usd-ngn", name: "US dollar to Naira", group: "Exchange rates", unit: "NGN", sourceId: "exchangerate", metric: "rate", query: { base: "USD", quote: "NGN" }, ruleCategory: "Economics" },
  { id: "paxg-usd", name: "PAX Gold price", group: "RWA", unit: "USD", sourceId: "defillama", metric: "price", query: { chain: "ethereum", tokenAddress: "0x45804880De22913dAFE09f4980848ECE6EcbAf78" }, ruleCategory: "RWA" },
];

test("parseTrendRequest reads a feed chart request and rejects other providers", () => {
  assert.deepEqual(
    parseTrendRequest({ source: "feed", sourceId: "ExchangeRate", metric: "rate", "q.base": "USD", "q.quote": "NGN" }),
    { source: "feed", sourceId: "exchangerate", metric: "rate", query: { base: "USD", quote: "NGN" } },
  );
  assert.equal(parseTrendRequest({ source: "feed", sourceId: "coingecko", metric: "x" }), null);
  assert.equal(parseTrendRequest({ source: "feed", sourceId: "fred", metric: "" }), null);
  assert.deepEqual(parseTrendRequest({ source: "feed", sourceId: "fred", metric: "v", "q.seriesId": "DGS10", "q.bad-key": "1", "q.long": "x".repeat(200) }),
    { source: "feed", sourceId: "fred", metric: "v", query: { seriesId: "DGS10" } });
});

test("feedForMarket matches a market to the feed that reads the same figure", () => {
  assert.equal(feedForMarket({ sourceId: "exchangerate", metric: "rate", query: { base: "usd", quote: "NGN", snapshot: "x" } }, FEEDS)?.id, "usd-ngn");
  assert.equal(feedForMarket({ sourceId: "defillama", metric: "price", query: { chain: "ethereum", tokenAddress: "0x45804880de22913dafe09f4980848ece6ecbaf78" } }, FEEDS)?.id, "paxg-usd");
  assert.equal(feedForMarket({ sourceId: "exchangerate", metric: "rate", query: { base: "USD", quote: "GHS" } }, FEEDS), null);
  assert.equal(feedForMarket({ sourceId: "exchangerate", metric: "other", query: { base: "USD", quote: "NGN" } }, FEEDS), null);
});

test("trendFromReadings draws stored readings oldest first", () => {
  const chart = trendFromReadings([
    { value: 1532.4, observedAt: "2026-12-23T12:00:00Z" },
    { value: 1489, observedAt: "2026-12-20T12:00:00Z" },
    { value: 1500, observedAt: "2026-12-21T12:00:00Z" },
  ]);
  assert.deepEqual(chart?.trend, [1489, 1500, 1532.4]);
  assert.equal(chart?.change24h, 2.91);
  assert.equal(trendFromReadings([{ value: 1, observedAt: "2026-12-20T00:00:00Z" }]), null);
});

test("a price chart is the last day of CoinGecko's 7-day sparkline, ending on the current price", () => {
  // 169 hourly prices over 7 days: the last day is the last 25.
  const sparkline = Array.from({ length: 169 }, (_, index) => 100 + index);
  const chart = dayTrendFromSparkline(sparkline, 300, 12.345);
  assert.ok(chart);
  assert.equal(chart.trend[0], 244);
  assert.equal(chart.trend.at(-1), 300);
  assert.equal(chart.trend.length, 26);
  assert.equal(chart.change24h, 12.35, "CoinGecko's own 24-hour change is kept");
  assert.equal(dayTrendFromSparkline([], null, null), null);
  assert.equal(dayTrendFromSparkline([5], null, null), null);
  assert.deepEqual(dayTrendFromSparkline([1, 2], null, null), { trend: [1, 2], change24h: 100 });
});
