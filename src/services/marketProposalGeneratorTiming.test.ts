import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
let MAX_RESOLUTION_DELAY_MINUTES: number;
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these parser tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates, MAX_RESOLUTION_DELAY_MINUTES } = await import("./marketProposalGenerator.js"));
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const baseTemplate = {
  id: "btc-usd-threshold",
  category: "Digital Assets",
  question: "Will Bitcoin trade above 100000 USD?",
  description: "This candidate resolves using the configured CoinGecko market data at the observation time.",
  sourceId: "coingecko",
  metric: "market_data.current_price.usd",
  comparison: "ABOVE",
  targetValue: 100000,
  currency: "USD",
  query: { coinId: "bitcoin", vsCurrency: "usd" },
  closeAfterMinutes: 360,
  resolveAfterMinutes: 375,
};

test("accepts a template whose evidence is prepared shortly after close", () => {
  assert.equal(parseGenerationTemplates(JSON.stringify([baseTemplate])).length, 1);
});

test("accepts a gap of exactly the maximum allowed evidence delay", () => {
  const edge = { ...baseTemplate, resolveAfterMinutes: baseTemplate.closeAfterMinutes + MAX_RESOLUTION_DELAY_MINUTES };
  assert.equal(parseGenerationTemplates(JSON.stringify([edge])).length, 1);
});

test("rejects a gap one minute beyond the maximum allowed evidence delay", () => {
  const tooLate = { ...baseTemplate, resolveAfterMinutes: baseTemplate.closeAfterMinutes + MAX_RESOLUTION_DELAY_MINUTES + 1 };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([tooLate])), /at most 90 minutes after closeAfterMinutes/i);
});

test("rejects a one-day gap that would put evidence after the validator window", () => {
  const oneDay = { ...baseTemplate, closeAfterMinutes: 43200, resolveAfterMinutes: 44640 };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([oneDay])), /at most 90 minutes after closeAfterMinutes/i);
});
