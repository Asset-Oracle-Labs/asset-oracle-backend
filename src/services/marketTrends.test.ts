import { strict as assert } from "node:assert";
import test from "node:test";
import { coingeckoSeries, coingeckoVsCurrency, parseTrendRequest, thin, trendFromCoinGecko } from "./marketTrends.js";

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
