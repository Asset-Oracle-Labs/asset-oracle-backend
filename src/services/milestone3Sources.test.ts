import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";

let generator: typeof import("./marketProposalGenerator.js");
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  generator = await import("./marketProposalGenerator.js");
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

test("tokenized stocks are CoinGecko xStock price markets that open on weekdays only", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
  const stocks = all.filter((template) => template.category === "RWA" && template.sourceId === "coingecko" && String(template.id).includes("xstock"));
  // Tesla, Nvidia, Apple, S&P 500, SpaceX and Nasdaq 100, plus (owner, 28 Dec 2026) Alphabet, Amazon, Meta,
  // Microsoft, Coinbase, Circle, MicroStrategy and Robinhood, above and below.
  assert.equal(stocks.length, 28);
  for (const template of stocks) {
    assert.equal(template.weekdaysOnly, true, String(template.id));
    assert.equal(template.metric, "market_data.current_price.usd");
  }
  const parsed = generator.parseGenerationTemplates(JSON.stringify(stocks));
  assert.equal(parsed.length, 28);
  // CoinGecko's ids: SpaceX's ends in "xstocks" (plural); "spacex-xstock" has no price, so no SpaceX market ever opened.
  const coinIds = new Set(stocks.map((template) => (template.query as { coinId?: string }).coinId));
  assert.deepEqual([...coinIds].sort(), [
    "alphabet-xstock", "amazon-xstock", "apple-xstock", "circle-xstock", "coinbase-xstock", "meta-xstock", "microsoft-xstock",
    "microstrategy-xstock", "nasdaq-xstock", "nvidia-xstock", "robinhood-xstock", "sp500-xstock", "spacex-xstocks", "tesla-xstock",
  ]);
});

test("weekend check uses Lagos time", () => {
  // Friday 23:30 UTC is Saturday 00:30 in Lagos.
  assert.equal(generator.isLagosWeekend(Date.parse("2026-12-04T23:30:00Z")), true);
  assert.equal(generator.isLagosWeekend(Date.parse("2026-12-04T12:00:00Z")), false);
  // Sunday 23:30 UTC is Monday 00:30 in Lagos.
  assert.equal(generator.isLagosWeekend(Date.parse("2026-12-06T23:30:00Z")), false);
});
