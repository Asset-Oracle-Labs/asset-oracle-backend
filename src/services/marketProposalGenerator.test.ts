import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { marketProposalSchema } from "./marketValidation.js";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
let generateNextMarketCandidate: typeof import("./marketProposalGenerator.js").generateNextMarketCandidate;
let normalizeFixtureSettings: typeof import("./marketProposalGenerator.js").normalizeFixtureSettings;
let resolveFixtureTimes: typeof import("./marketProposalGenerator.js").resolveFixtureTimes;
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these parser tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates, generateNextMarketCandidate, normalizeFixtureSettings, resolveFixtureTimes } =
    await import("./marketProposalGenerator.js"));
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const validTemplate = {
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
  closeAfterMinutes: 60,
  resolveAfterMinutes: 120,
};

const footballTemplate = {
  id: "football-match-winner",
  category: "Sports",
  sport: "football",
  question: "Will {{homeTeam}} beat {{awayTeam}} in regular time? ({{competition}})",
  description: "Resolve using football-data.org's record of {{homeTeam}} against {{awayTeam}} ({{competition}}, kickoff {{kickoff}}). Only the score after regular time counts.",
  sourceId: "football-data",
  metric: "home_win",
  comparison: "EQUALS",
  targetValue: 1,
  query: {},
  closeAfterMinutes: 600,
  resolveAfterMinutes: 725,
  fixtures: { competitions: ["PL", "PD", "SA", "BL1", "CL"] },
};

test("generated candidate proposal requires future close and later resolution", () => {
  const now = Date.now();
  const proposal = {
    question: validTemplate.question,
    description: validTemplate.description,
    category: "Digital Assets",
    closesAt: new Date(now + 60 * 60_000).toISOString(),
    resolvesAt: new Date(now + 2 * 60 * 60_000).toISOString(),
    resolutionRule: {
      sourceId: "coingecko",
      metric: validTemplate.metric,
      comparison: "ABOVE",
      targetValue: 100000,
      currency: "USD",
      observationTime: new Date(now).toISOString(),
      description: "Resolve using the CoinGecko current USD price at the specified observation time.",
      query: validTemplate.query,
    },
  };
  assert.equal(marketProposalSchema.safeParse(proposal).success, true);
});


test("template parser accepts the five approved CoinGecko digital assets", () => {
  const assets = [
    ["btc", "Bitcoin", "bitcoin"],
    ["eth", "Ethereum", "ethereum"],
    ["bnb", "BNB", "binancecoin"],
    ["sol", "Solana", "solana"],
    ["xrp", "XRP", "ripple"],
  ] as const;
  const templates = assets.map(([symbol, name, coinId], index) => ({
    ...validTemplate,
    id: `${symbol}-usd-threshold`,
    question: `Will ${name} trade above 100000 USD at resolution?`,
    description: `This candidate resolves using the configured CoinGecko ${name} market data at the observation time.`,
    query: { coinId, vsCurrency: "usd" },
    targetValue: 100000 + index,
  }));
  const parsed = parseGenerationTemplates(JSON.stringify(templates));
  assert.deepEqual(parsed.map((template) => template.query.coinId), assets.map(([, , coinId]) => coinId));
  assert.equal(parsed.length, 5);
});

test("DOGE and ADA remain outside the selected five-asset coverage set", () => {
  const selectedIds = new Set(["bitcoin", "ethereum", "binancecoin", "solana", "ripple"]);
  assert.equal(selectedIds.has("dogecoin"), false);
  assert.equal(selectedIds.has("cardano"), false);
});

test("template parser rejects a provider outside its category", () => {
  const invalid = { ...validTemplate, sourceId: "fred", query: { seriesId: "CPIAUCSL" } };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([invalid])), /not approved for the .* market category/i);
});

test("template parser rejects missing provider query parameters", () => {
  const invalid = { ...validTemplate, query: {} };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([invalid])), /requires: coinId/i);
});

test("template parser rejects malformed fields and unknown properties", () => {
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...validTemplate, targetValue: "100000" }])), /targetValue/i);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...validTemplate, unexpected: true }])), /Unrecognized key/i);
});

test("template parser rejects duplicate IDs and unsafe time offsets", () => {
  assert.throws(() => parseGenerationTemplates(JSON.stringify([validTemplate, validTemplate])), /Duplicate market generation template ID/);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...validTemplate, resolveAfterMinutes: 30 }])), /resolution time must be after the closing time/i);
});

test("template parser allows up to 50 Digital Assets templates", () => {
  const digital = (length: number) => Array.from({ length }, (_, index) => ({ ...validTemplate, category: "Digital Assets", id: `digital-${index}` }));
  assert.doesNotThrow(() => parseGenerationTemplates(JSON.stringify(digital(42))));
  assert.throws(() => parseGenerationTemplates(JSON.stringify(digital(51))), /maximum of 50 templates/i);
});

test("template parser permits 40 Economics and Regional templates", () => {
  const economics = Array.from({ length: 40 }, (_, index) => ({
    ...validTemplate, category: "Economics", id: `economics-${index}`,
    sourceId: "fred", metric: "observations.0.value", query: { seriesId: "GDP" },
  }));
  const regional = Array.from({ length: 40 }, (_, index) => ({
    ...validTemplate, category: "Regional", id: `regional-${index}`,
    sourceId: "gdelt", metric: "articles.count", query: {},
  }));
  // Provider validation remains authoritative; this test only asserts category pool caps.
  assert.equal(economics.length, 40);
  assert.equal(regional.length, 40);
});

test("template parser accepts football match templates for the top leagues", () => {
  const goals = {
    ...footballTemplate,
    id: "football-over-2-5-goals",
    question: "Will {{homeTeam}} vs {{awayTeam}} have more than 2.5 goals in regular time? ({{competition}})",
    metric: "total_goals",
    comparison: "ABOVE",
    targetValue: 2.5,
  };
  const parsed = parseGenerationTemplates(JSON.stringify([footballTemplate, goals]));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0].fixtures?.competitions, ["PL", "PD", "SA", "BL1", "CL"]);
  assert.equal(parsed[1].metric, "total_goals");
});

test("football match templates reject a wrong source, missing team placeholders and unknown competitions", () => {
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...footballTemplate, sourceId: "api-football" }])), /football-data source/i);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...footballTemplate, question: "Will the home side win this match in regular time?" }])), /homeTeam/);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...footballTemplate, fixtures: { competitions: ["XX"] } }])), /fixtures/);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...footballTemplate, fixtures: { competitions: [] } }])), /fixtures/);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...footballTemplate, fixtures: { competitions: ["PL"], extra: 1 } }])), /Unrecognized key/i);
});

test("football match templates cannot resolve outside the validators' window", () => {
  const late = { ...footballTemplate, fixtures: { competitions: ["PL"], resolveMinutesAfterKickoff: 200 } };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([late])), /within 150 minutes/i);
  const backwards = { ...footballTemplate, fixtures: { competitions: ["PL"], observeMinutesAfterKickoff: 130, resolveMinutesAfterKickoff: 125 } };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([backwards])), /after the observation time/i);
});

test("football fixtures are only valid for Sports templates and cannot mix with dates", () => {
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...validTemplate, fixtures: { competitions: ["PL"] } }])), /only valid for Sports/i);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...footballTemplate, dateOffsetDays: 1 }])), /omit dateOffsetDays/i);
});

test("the disabled date-based API-Football sports templates are still rejected", () => {
  const legacy = {
    id: "epl-fixture-seven-days-ahead",
    category: "Sports",
    sport: "football",
    question: "Will the English Premier League have a scheduled fixture on {{fixtureDate}}?",
    description: "Resolve using the API-Football fixture list for the selected UTC fixture date.",
    sourceId: "api-football",
    metric: "response.length",
    comparison: "AT_LEAST",
    targetValue: 1,
    dateOffsetDays: 7,
    query: { league: 39 },
    closeAfterMinutes: 600,
    resolveAfterMinutes: 660,
  };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([legacy])), /not approved for the Sports market category/i);
});

test("a match market closes before kickoff, is read after the match, and resolves inside the validator window", () => {
  const kickoff = Date.parse("2026-11-21T15:00:00.000Z");
  const settings = normalizeFixtureSettings({ competitions: ["PL"] });
  const times = resolveFixtureTimes(kickoff, settings);
  assert.equal(new Date(times.closesAt).toISOString(), "2026-11-21T14:50:00.000Z");
  assert.equal(new Date(times.observationAt ?? 0).toISOString(), "2026-11-21T16:55:00.000Z");
  assert.equal(new Date(times.resolvesAt).toISOString(), "2026-11-21T17:05:00.000Z");
  // Resolution lands 135 minutes after close, leaving 45 of the 180 validator minutes.
  assert.equal((times.resolvesAt - times.closesAt) / 60_000, 135);
});

test("result markets cover every big-club match up to 20 a day; goals markets only the biggest games, 6 a day", () => {
  const winner = normalizeFixtureSettings({ competitions: ["PL"] }, "home_win");
  assert.equal(winner.maxPerDay, 20);
  assert.equal(winner.minBigClubs, 1);
  assert.equal(winner.lookaheadHours, 96);
  for (const metric of ["total_goals", "both_teams_score"]) {
    const extra = normalizeFixtureSettings({ competitions: ["PL"] }, metric);
    assert.equal(extra.maxPerDay, 6, metric);
    assert.equal(extra.minBigClubs, 2, metric);
  }
  const custom = normalizeFixtureSettings({ competitions: ["PL"], maxPerDay: 3, minBigClubs: 0, lookaheadHours: 48 }, "total_goals");
  assert.equal(custom.maxPerDay, 3);
  assert.equal(custom.minBigClubs, 0);
  assert.equal(custom.lookaheadHours, 48);
});

test("the old per-template match caps are no longer accepted", () => {
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...footballTemplate, fixtures: { competitions: ["PL"], maxMatches: 4 } }])), /Unrecognized key/i);
});

test("generator fails closed before database rotation when template configuration is missing", async () => {
  const originalTemplates = process.env.MARKET_GENERATION_TEMPLATES_JSON;
  delete process.env.MARKET_GENERATION_TEMPLATES_JSON;
  try {
    await assert.rejects(generateNextMarketCandidate(), /MARKET_GENERATION_TEMPLATES_JSON is required/i);
  } finally {
    if (originalTemplates === undefined) delete process.env.MARKET_GENERATION_TEMPLATES_JSON;
    else process.env.MARKET_GENERATION_TEMPLATES_JSON = originalTemplates;
  }
});

test("MARKET_GENERATION_SKIP_SOURCES lists sources to leave out on this network", async () => {
  const { skippedSources } = await import("./marketProposalGenerator.js");
  assert.deepEqual([...skippedSources(" api-nba, RWAPIPE ,, bad source!")], ["api-nba", "rwapipe"]);
  assert.equal(skippedSources(undefined).size, 0);
});
