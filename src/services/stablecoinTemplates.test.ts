import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { coinMetricKind, groupByQuoteCurrency, metricQuoteCurrency, quoteCurrencyOf, supplyFromMarketCap } from "./coinQuote.js";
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

test("24-hour average price and supply metrics are accepted and read as price and supply", () => {
  assert.equal(isSupportedMetric("coingecko", "market_data.average_price_24h.usd"), true);
  assert.equal(isSupportedMetric("coingecko", "market_data.circulating_supply.usd"), true);
  assert.equal(coinMetricKind("market_data.average_price_24h.usd"), "price");
  assert.equal(coinMetricKind("market_data.circulating_supply.usd"), "supply");
  assert.equal(metricQuoteCurrency("market_data.average_price_24h.usd"), "usd");
});

test("supply is market cap / price to 6 significant figures, so tiny price noise does not look like a mint", () => {
  assert.equal(supplyFromMarketCap(185_000_000_000, 1.0002), 184963000000);
  assert.equal(supplyFromMarketCap(185_000_000_000.4, 1.0002), 184963000000);
  assert.equal(supplyFromMarketCap(0, 1), null);
  assert.equal(supplyFromMarketCap(100, 0), null);
});

test("every template in the live config is valid", () => {
  const live = parseGenerationTemplates(readFileSync(new URL("../../config/market-generation-templates.json", import.meta.url), "utf8"));
  assert.ok(live.length >= 100);
  // Small tokens settle on the 24-hour average; their volume and market-cap markets are gone.
  assert.ok(live.some((template) => template.id === "wkc-avg-price-higher"));
  // One market per 24-hour token (owner, 22 Dec 2026): the old 3% above and below pair is gone.
  assert.ok(!live.some((template) => template.id === "wkc-avg-price-above-5" || template.id === "wkc-avg-price-below-5"));
  assert.ok(!live.some((template) => template.id === "wkc-volume" || template.id === "wkc-market-cap"));
  // "Unchanged" markets start from the exact value and are refunded when nothing moved.
  const unchanged = live.filter((template) => template.refundIfUnchanged);
  assert.ok(unchanged.length > 0);
  assert.ok(unchanged.every((template) => template.targetRounding === undefined
    && (template.targetOffsetPercent === 0 || (template.targetValue === 0 && (/_change_24h_pct$/.test(template.metric) || ["ht_margin", "winner_margin", "winner_side"].includes(template.metric))))));
  // No fixed Ondo line any more.
  assert.ok(!live.some((template) => template.id === "ondo-finance-protocol-tvl-above-3b"));
});

test("refundIfUnchanged is refused with a non-zero offset", () => {
  const [first] = JSON.parse(example) as Array<Record<string, unknown>>;
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...first, refundIfUnchanged: true, targetOffsetPercent: 0.1 }])), /refundIfUnchanged/);
});

test("stablecoin markets run for 7 days (owner, 22 Dec 2026)", async () => {
  const { repositoryConfigJson } = await import("./networkConfig.js");
  const stablecoins = new Set(["tether", "usd-coin", "dai", "ethena-usde", "compliant-naira", "zarp-stablecoin", "celo-kenyan-shilling", "cghs"]);
  for (const network of ["testnet", "mainnet"] as const) {
    const templates = parseGenerationTemplates(repositoryConfigJson("config/market-generation-templates.json", network, process.cwd(), {})!)
      .filter((template) => template.sourceId === "coingecko" && stablecoins.has(String(template.query.coinId)));
    assert.ok(templates.length > 0, network);
    for (const template of templates) {
      assert.equal(template.closeAfterMinutes, 10080, template.id);
      assert.equal(template.stakingCutoffMinutes, 1440, template.id);
    }
  }
});
