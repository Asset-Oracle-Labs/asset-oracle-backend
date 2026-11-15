import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
let resolveMarketTimes: typeof import("./marketProposalGenerator.js").resolveMarketTimes;
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates, resolveMarketTimes } = await import("./marketProposalGenerator.js"));
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const daily = { closeAfterMinutes: 780, resolveAfterMinutes: 795, closeAtUtc: "18:00" };

test("a daily market closes at the fixed UTC time and resolves 15 minutes later", () => {
  const now = Date.UTC(2026, 10, 16, 5, 10, 30);
  const times = resolveMarketTimes(daily, now);
  assert.ok(times);
  assert.equal(times.closesAt, Date.UTC(2026, 10, 16, 18, 0, 0));
  assert.equal(times.resolvesAt, Date.UTC(2026, 10, 16, 18, 15, 0));
});

test("the close time does not move when the run is delayed", () => {
  const early = resolveMarketTimes(daily, Date.UTC(2026, 10, 16, 5, 0, 0));
  const late = resolveMarketTimes(daily, Date.UTC(2026, 10, 16, 7, 40, 0));
  assert.equal(early?.closesAt, late?.closesAt);
});

test("a run with less than three hours left skips the day", () => {
  assert.notEqual(resolveMarketTimes(daily, Date.UTC(2026, 10, 16, 15, 0, 0)), null);
  assert.equal(resolveMarketTimes(daily, Date.UTC(2026, 10, 16, 15, 0, 1)), null);
  assert.equal(resolveMarketTimes(daily, Date.UTC(2026, 10, 16, 19, 30, 0)), null);
});

test("without a fixed close time, times are relative to now", () => {
  const now = Date.UTC(2026, 10, 16, 5, 0, 0);
  const times = resolveMarketTimes({ closeAfterMinutes: 360, resolveAfterMinutes: 375 }, now);
  assert.equal(times?.closesAt, now + 360 * 60_000);
  assert.equal(times?.resolvesAt, now + 375 * 60_000);
});

const baseTemplate = {
  id: "btc-above-spot-plus-2",
  category: "Digital Assets",
  question: "Will Bitcoin trade above {{targetValue}} USD at resolution?",
  description: "Resolve using CoinGecko Bitcoin market data. The target is set about 2 percent above the price when this market was generated.",
  sourceId: "coingecko",
  metric: "market_data.current_price.usd",
  comparison: "ABOVE",
  targetMode: "percent_from_spot",
  targetOffsetPercent: 2,
  targetRounding: 1000,
  currency: "USD",
  query: { coinId: "bitcoin", vsCurrency: "usd" },
  ...daily,
};

test("accepts a template with a daily close time, at any hour of the day", () => {
  assert.equal(parseGenerationTemplates(JSON.stringify([baseTemplate])).length, 1);
});

test("rejects a malformed close time", () => {
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...baseTemplate, closeAtUtc: "25:00" }])), /closeAtUtc/);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...baseTemplate, closeAtUtc: "6pm" }])), /closeAtUtc/);
});

test("accepts an above and a below template for the same coin", () => {
  const below = {
    ...baseTemplate,
    id: "btc-below-spot-minus-2",
    question: "Will Bitcoin trade below {{targetValue}} USD at resolution?",
    comparison: "BELOW",
    targetOffsetPercent: -2,
  };
  assert.equal(parseGenerationTemplates(JSON.stringify([baseTemplate, below])).length, 2);
});
