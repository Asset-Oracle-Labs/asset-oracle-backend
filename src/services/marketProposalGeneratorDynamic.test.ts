import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
let createMarketCandidateHash: typeof import("./marketGenerationStore.js").createMarketCandidateHash;
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates } = await import("./marketProposalGenerator.js"));
  ({ createMarketCandidateHash } = await import("./marketGenerationStore.js"));
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const dynamicTemplate = {
  id: "btc-above-spot-plus-3",
  category: "Digital Assets",
  question: "Will Bitcoin trade above {{targetValue}} USD at resolution?",
  description: "Resolve using CoinGecko Bitcoin market data. The target is set about 3% above the price when this market was generated.",
  sourceId: "coingecko",
  metric: "market_data.current_price.usd",
  comparison: "ABOVE",
  targetMode: "percent_from_spot",
  targetOffsetPercent: 3,
  targetRounding: 1000,
  currency: "USD",
  query: { coinId: "bitcoin", vsCurrency: "usd" },
  closeAfterMinutes: 360,
  resolveAfterMinutes: 375,
};

test("accepts a price-relative template without a fixed target", () => {
  const parsed = parseGenerationTemplates(JSON.stringify([dynamicTemplate]));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].targetMode, "percent_from_spot");
});

test("requires the offset and the question placeholder", () => {
  const { targetOffsetPercent: _offset, ...withoutOffset } = dynamicTemplate;
  assert.throws(() => parseGenerationTemplates(JSON.stringify([withoutOffset])), /targetOffsetPercent/);
  assert.throws(
    () => parseGenerationTemplates(JSON.stringify([{ ...dynamicTemplate, question: "Will Bitcoin trade above the target at resolution?" }])),
    /\{\{targetValue\}\}/,
  );
});

test("rejects a fixed target combined with a price-relative mode", () => {
  assert.throws(
    () => parseGenerationTemplates(JSON.stringify([{ ...dynamicTemplate, targetValue: 100000 }])),
    /Omit targetValue/,
  );
});

test("price-relative mode is limited to CoinGecko templates with a coin ID", () => {
  assert.throws(
    () => parseGenerationTemplates(JSON.stringify([{ ...dynamicTemplate, query: { vsCurrency: "usd" } }])),
    /percent_from_spot currently supports CoinGecko/,
  );
});

test("a fixed-mode template still needs its target, and cannot carry offset fields", () => {
  const fixed = { ...dynamicTemplate, targetMode: undefined, targetOffsetPercent: undefined, targetRounding: undefined, question: "Will Bitcoin trade above 100000 USD?" };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([fixed])), /targetValue is required/);
  assert.throws(
    () => parseGenerationTemplates(JSON.stringify([{ ...fixed, targetValue: 100000, targetOffsetPercent: 3 }])),
    /only valid with targetMode percent_from_spot/,
  );
  assert.equal(parseGenerationTemplates(JSON.stringify([{ ...fixed, targetValue: 100000 }])).length, 1);
});

test("a price-relative candidate keeps the same identity as the price moves", () => {
  const proposalAt = (value: number) => ({
    question: `Will Bitcoin trade above ${value} USD at resolution?`,
    description: dynamicTemplate.description,
    category: "Digital Assets" as const,
    closesAt: "2027-01-01T06:00:00.000Z",
    resolvesAt: "2027-01-01T06:15:00.000Z",
    resolutionRule: {
      sourceId: "coingecko",
      metric: "market_data.current_price.usd",
      comparison: "ABOVE" as const,
      targetValue: value,
      currency: "USD",
      observationTime: "2027-01-01T06:00:00.000Z",
      description: "Resolve using the CoinGecko current USD price at the observation time.",
      query: { coinId: "bitcoin", vsCurrency: "usd" },
    },
  });
  const schedule = { closeAfterMinutes: 360, resolveAfterMinutes: 375, dynamicKey: "btc-above-spot-plus-3|ABOVE|3|1000" };
  assert.equal(
    createMarketCandidateHash(proposalAt(122000), schedule),
    createMarketCandidateHash(proposalAt(123000), schedule),
  );
  assert.notEqual(
    createMarketCandidateHash(proposalAt(122000), schedule),
    createMarketCandidateHash(proposalAt(122000), { ...schedule, dynamicKey: "btc-above-spot-plus-5|ABOVE|5|1000" }),
  );
});
