import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { isSupportedMetric } from "./marketEvidenceMetrics.js";
import { selectProvidersForMarket } from "./marketProviderRouter.js";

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

const example = readFileSync(new URL("../../docs/market-generation-templates.asset-chain.example.json", import.meta.url), "utf8");

test("the Asset Chain example has one valid transfer-count template for each of the three tokens", () => {
  const parsed = parseGenerationTemplates(example);
  assert.equal(parsed.length, 3);
  assert.ok(parsed.every((template) => template.sourceId === "assetchain" && template.targetMode === "percent_from_spot"));
  assert.equal(new Set(parsed.map((template) => String(template.query.tokenAddress).toLowerCase())).size, 3);
});

test("Asset Chain is an approved Digital Assets source with two metrics", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "Digital Assets", sourceId: "assetchain" }), ["assetchain"]);
  assert.equal(isSupportedMetric("assetchain", "transfers_24h"), true);
  assert.equal(isSupportedMetric("assetchain", "total_supply"), true);
  assert.equal(isSupportedMetric("assetchain", "holders"), false);
});

test("a template needs a token address, and a bad address is refused", () => {
  const [first] = JSON.parse(example) as Array<Record<string, unknown>>;
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...first, query: { chain: "asset-chain-mainnet" } }])), /percent_from_spot|tokenAddress/i);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...first, query: { chain: "asset-chain-mainnet", tokenAddress: "0x123" } }])));
});

test("the symbol check can be added to a template", () => {
  const [first] = JSON.parse(example) as Array<{ query: Record<string, unknown> }>;
  const withSymbol = { ...first, query: { ...first.query, tokenSymbol: "XEND" } };
  assert.equal(parseGenerationTemplates(JSON.stringify([withSymbol]))[0]!.query.tokenSymbol, "XEND");
});
