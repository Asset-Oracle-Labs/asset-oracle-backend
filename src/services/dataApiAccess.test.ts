import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { apiFeedsFrom, hiddenSources } = await import("./dataApiAccess.js");
const { ALL_DATA_FEEDS } = await import("./dataFeedCatalog.js");

test("mainnet keeps CoinGecko, CoinMarketCap and ExchangeRate-API feeds out of the developer API; testnet shows all", () => {
  const hidden = hiddenSources({}, "mainnet");
  assert.deepEqual([...hidden].sort(), ["coingecko", "coinmarketcap-rwa", "exchangerate"]);
  assert.equal(hiddenSources({}, "testnet").size, 0);
  const shown = apiFeedsFrom(ALL_DATA_FEEDS, hidden);
  assert.ok(shown.length > 0 && shown.length < ALL_DATA_FEEDS.length);
  assert.ok(shown.every((feed) => !hidden.has(feed.sourceId)));
  // Our own and open sources stay: Asset Chain tokens, IMF, World Bank, FRED.
  for (const source of ["assetclaw", "imf", "world-bank", "fred"]) assert.ok(shown.some((feed) => feed.sourceId === source), source);
});

test("DATA_API_HIDDEN_SOURCES overrides the list; none shows everything", () => {
  assert.equal(hiddenSources({ DATA_API_HIDDEN_SOURCES: "none" }, "mainnet").size, 0);
  assert.deepEqual([...hiddenSources({ DATA_API_HIDDEN_SOURCES: " CoinGecko , fred " }, "mainnet")], ["coingecko", "fred"]);
});
