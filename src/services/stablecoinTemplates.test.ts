import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { coinMetricKind, groupByQuoteCurrency, metricQuoteCurrency, quoteCurrencyOf } from "./coinQuote.js";
import { isSupportedMetric } from "./marketEvidenceMetrics.js";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates } = await import("./marketProposalGenerator.js"));
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const example = readFileSync(new URL("../../docs/market-generation-templates.stablecoins.example.json", import.meta.url), "utf8");

test("the stablecoin example has a market cap and a volume market for each of the five coins", () => {
  const parsed = parseGenerationTemplates(example);
  assert.equal(parsed.length, 10);
  assert.ok(parsed.every((template) => template.targetMode === "percent_from_spot"));
  const coins = new Set(parsed.map((template) => String(template.query.coinId)));
  assert.deepEqual([...coins].sort(), ["compliant-naira", "dai", "tether", "usd-coin", "zarp-stablecoin"]);
  assert.equal(parsed.filter((template) => coinMetricKind(template.metric) === "market_cap").length, 5);
  assert.equal(parsed.filter((template) => coinMetricKind(template.metric) === "total_volume").length, 5);
});

test("all ten templates are dollar markets, so one CoinGecko request covers them", () => {
  const groups = groupByQuoteCurrency(parseGenerationTemplates(example));
  assert.deepEqual([...groups.keys()], ["usd"]);
  assert.equal(groups.get("usd")!.length, 10);
});

test("market cap and volume metrics are accepted as CoinGecko evidence", () => {
  assert.equal(isSupportedMetric("coingecko", "market_data.market_cap.usd"), true);
  assert.equal(isSupportedMetric("coingecko", "market_data.total_volume.usd"), true);
  assert.equal(isSupportedMetric("coingecko", "market_data.fully_diluted_valuation.usd"), false);
});

test("a metric and query in different currencies are rejected", () => {
  const [first] = JSON.parse(example) as Array<Record<string, unknown>>;
  const mismatched = { ...first, query: { coinId: "tether", vsCurrency: "ngn" } };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([mismatched])), /must match/);
});

test("quote currency and metric kind helpers", () => {
  assert.equal(quoteCurrencyOf({}), "usd");
  assert.equal(quoteCurrencyOf({ vsCurrency: " NGN " }), "ngn");
  assert.equal(metricQuoteCurrency("market_data.current_price.zar"), "zar");
  assert.equal(metricQuoteCurrency("market_data.market_cap.usd"), "usd");
  assert.equal(metricQuoteCurrency("market_data.total_volume.ngn"), "ngn");
  assert.equal(metricQuoteCurrency("price_usd"), "usd");
  assert.equal(metricQuoteCurrency("tvl"), null);
  assert.equal(coinMetricKind("market_data.current_price.usd"), "price");
  assert.equal(coinMetricKind("market_data.market_cap.usd"), "market_cap");
  assert.equal(coinMetricKind("market_data.total_volume.usd"), "total_volume");
});
