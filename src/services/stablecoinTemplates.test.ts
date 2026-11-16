import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { groupByQuoteCurrency, metricQuoteCurrency, quoteCurrencyOf } from "./coinQuote.js";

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

test("the stablecoin example templates are all valid", () => {
  const parsed = parseGenerationTemplates(example);
  assert.equal(parsed.length, 5);
  assert.ok(parsed.every((template) => template.targetMode === "percent_from_spot"));
});

test("the naira and rand stablecoins are priced in their own currency", () => {
  const parsed = parseGenerationTemplates(example);
  const currencies = Object.fromEntries(parsed.map((template) => [String(template.query.coinId), quoteCurrencyOf(template.query)]));
  assert.equal(currencies["compliant-naira"], "ngn");
  assert.equal(currencies["zarp-stablecoin"], "zar");
  assert.equal(currencies["tether"], "usd");
});

test("templates are grouped so one request is made per currency", () => {
  const groups = groupByQuoteCurrency(parseGenerationTemplates(example));
  assert.deepEqual([...groups.keys()].sort(), ["ngn", "usd", "zar"]);
  assert.equal(groups.get("usd")!.length, 3);
});

test("a metric and query in different currencies are rejected", () => {
  const [first] = JSON.parse(example) as Array<Record<string, unknown>>;
  const mismatched = { ...first, metric: "market_data.current_price.usd", query: { coinId: "compliant-naira", vsCurrency: "ngn" } };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([mismatched])), /must match/);
});

test("quote currency helpers", () => {
  assert.equal(quoteCurrencyOf({}), "usd");
  assert.equal(quoteCurrencyOf({ vsCurrency: " NGN " }), "ngn");
  assert.equal(metricQuoteCurrency("market_data.current_price.zar"), "zar");
  assert.equal(metricQuoteCurrency("price_usd"), "usd");
  assert.equal(metricQuoteCurrency("tvl"), null);
});
