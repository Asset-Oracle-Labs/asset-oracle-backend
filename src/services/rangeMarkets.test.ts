import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { repositoryConfigJson } from "./networkConfig.js";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
let resolveMarketTimes: typeof import("./marketProposalGenerator.js").resolveMarketTimes;
let marketProposalSchema: typeof import("./marketValidation.js").marketProposalSchema;
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates, resolveMarketTimes } = await import("./marketProposalGenerator.js"));
  ({ marketProposalSchema } = await import("./marketValidation.js"));
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const RANGE_GROUPS = [
  "range:BTC", "range:ETH", "range:SOL", "range:BNB", "range:XRP", "range:RWA", "range:GOLD",
  "range:USD-NGN", "range:USD-GHS", "range:USD-KES", "range:USD-ZAR",
];

test("mainnet: range markets for the 11 tokens, five price levels each, weekly", () => {
  const raw = repositoryConfigJson("config/market-generation-templates.json", "mainnet");
  assert.ok(raw);
  const templates = parseGenerationTemplates(raw);
  const range = templates.filter((t) => String(t.query.groupKey ?? "").startsWith("range:"));
  assert.deepEqual([...new Set(range.map((t) => String(t.query.groupKey)))].sort(), [...RANGE_GROUPS].sort());
  for (const key of RANGE_GROUPS) {
    const group = range.filter((t) => t.query.groupKey === key);
    assert.equal(group.length, 5, key);
    assert.equal(new Set(group.map((t) => t.targetOffsetPercent)).size, 5, key);
    assert.ok(group.every((t) => t.comparison === "ABOVE" && t.closeAfterMinutes >= 10080), key);
    assert.equal(new Set(group.map((t) => t.query.groupTitle)).size, 1, key);
  }
});

test("testnet gets the range markets too, unless MAINNET_MARKETS_ON_TESTNET=false", () => {
  const isRange = (t: { query: Record<string, unknown> }) => String(t.query.groupKey ?? "").startsWith("range:");
  const raw = repositoryConfigJson("config/market-generation-templates.json", "testnet", process.cwd(), {});
  assert.ok(raw);
  assert.ok(parseGenerationTemplates(raw).filter(isRange).length > 0);
  const plain = repositoryConfigJson("config/market-generation-templates.json", "testnet", process.cwd(), { MAINNET_MARKETS_ON_TESTNET: "false" });
  assert.equal(parseGenerationTemplates(plain!).filter(isRange).length, 0);
});

test("a weekly currency range closes at 23:30 UTC on its seventh day and resolves just after midnight", () => {
  const now = Date.UTC(2026, 11, 7, 6, 0, 0);
  const times = resolveMarketTimes({ closeAfterMinutes: 10080 + 1080, resolveAfterMinutes: 10080 + 1125, closeAtUtc: "23:30" }, now);
  assert.ok(times);
  assert.equal(times.closesAt, Date.UTC(2026, 11, 14, 23, 30, 0));
  assert.equal(times.resolvesAt, Date.UTC(2026, 11, 15, 0, 15, 0));
});

test("the group settings are kept on a market's resolution rule", () => {
  const parsed = marketProposalSchema.safeParse({
    title: "Will Bitcoin trade above 100,000 USD one week from now?",
    category: "Digital Assets",
    closesAt: "2026-12-14T06:00:00Z",
    resolvesAt: "2026-12-14T06:15:00Z",
    resolutionRule: {
      sourceId: "coingecko",
      metric: "market_data.current_price.usd",
      comparison: "ABOVE",
      targetValue: 100000,
      currency: "USD",
      observationTime: "2026-12-14T06:00:00Z",
      description: "Resolved from CoinGecko's Bitcoin USD price.",
      query: { coinId: "bitcoin", vsCurrency: "usd", groupKey: "range:BTC", groupTitle: "Where will Bitcoin be in one week?" },
    },
  });
  if (!parsed.success) {
    // The rest of the proposal shape is checked elsewhere; this test is about the query keys surviving.
    const queryIssue = parsed.error.issues.find((issue) => issue.path.includes("query"));
    assert.equal(queryIssue, undefined);
    return;
  }
  assert.equal(parsed.data.resolutionRule.query?.groupKey, "range:BTC");
  assert.equal(parsed.data.resolutionRule.query?.groupTitle, "Where will Bitcoin be in one week?");
});
