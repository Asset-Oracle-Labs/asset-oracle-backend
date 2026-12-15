import test from "node:test";
import assert from "node:assert/strict";
import { marketProposalSchema, manualMarketProposalSchema } from "./marketValidation.js";

function validProposal(comparison: string = "AT_LEAST") {
  const closesAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const resolvesAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  return {
    question: "Will Bitcoin reach $100,000 by November?",
    description: "This market resolves YES if the approved BTC/USD source records the threshold.",
    category: "Digital Assets",
    closesAt,
    resolvesAt,
    resolutionRule: {
      sourceId: "coingecko",
      query: { coinId: "bitcoin", vsCurrency: "usd" },
      metric: "price_usd",
      comparison,
      targetValue: 100000,
      currency: "USD",
      observationTime: resolvesAt,
      description: "YES if the approved BTC/USD source records at least $100,000.",
    },
  };
}

function rwaProposal(sourceId: string, metric: string, query: Record<string, unknown>) {
  const base = validProposal();
  return {
    ...base,
    question: "Will the tokenized asset meet the threshold at resolution?",
    category: "RWA",
    resolutionRule: { ...base.resolutionRule, sourceId, metric, query },
  };
}

function footballProposal(metric: string, query: Record<string, unknown>, comparison = "EQUALS", targetValue = 1) {
  const base = validProposal();
  return {
    ...base,
    question: "Will Arsenal beat Chelsea in regular time?",
    category: "Sports",
    sport: "football",
    resolutionRule: { ...base.resolutionRule, sourceId: "football-data", metric, comparison, targetValue, query },
  };
}

const PAXG = "0x45804880De22913dAFE09f4980848ECE6EcbAf78";

test("market proposal schema accepts inclusive AT_LEAST comparison", () => {
  const parsed = marketProposalSchema.safeParse(validProposal("AT_LEAST"));
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.data.resolutionRule.comparison, "AT_LEAST");
    assert.equal(parsed.data.resolutionRule.targetValue, 100000);
  }
});

test("market proposal schema rejects unsupported comparison values", () => {
  const parsed = marketProposalSchema.safeParse(validProposal("GREATER_OR_EQUAL"));
  assert.equal(parsed.success, false);
});

test("market proposal schema requires resolution after closing", () => {
  const proposal = validProposal();
  proposal.resolvesAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const parsed = marketProposalSchema.safeParse(proposal);
  assert.equal(parsed.success, false);
});

test("sports markets reject providers that are not enabled for Sports", () => {
  const base = validProposal();
  const proposal = {
    ...base,
    category: "Sports",
    sport: "football",
    resolutionRule: {
      ...base.resolutionRule,
      sourceId: "sportmonks",
      metric: "data.length",
      query: { date: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10) },
    },
  };
  assert.equal(marketProposalSchema.safeParse(proposal).success, false);
});

test("Sports markets accept football-data match results and require a match ID", () => {
  for (const metric of ["home_win", "away_win", "draw", "total_goals", "both_teams_score"]) {
    assert.equal(marketProposalSchema.safeParse(footballProposal(metric, { matchId: 12345 })).success, true, metric);
  }
  assert.equal(marketProposalSchema.safeParse(footballProposal("home_win", {})).success, false);
  assert.equal(marketProposalSchema.safeParse(footballProposal("corners", { matchId: 12345 })).success, false);
  assert.equal(marketProposalSchema.safeParse(footballProposal("total_goals", { matchId: 12345 }, "ABOVE", 2.5)).success, true);
});

test("football-data markets keep team names and trusted crest links", () => {
  const query = {
    matchId: 12345, homeTeam: "Arsenal", awayTeam: "Chelsea", competition: "Premier League",
    homeCrest: "https://crests.football-data.org/57.png", awayCrest: "https://crests.football-data.org/61.png",
  };
  const parsed = marketProposalSchema.safeParse(footballProposal("home_win", query));
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.data.resolutionRule.query?.homeTeam, "Arsenal");
    assert.equal(parsed.data.resolutionRule.query?.homeCrest, "https://crests.football-data.org/57.png");
  }
  assert.equal(marketProposalSchema.safeParse(footballProposal("home_win", { ...query, homeCrest: "https://evil.example/x.png" })).success, false);
  assert.equal(marketProposalSchema.safeParse(footballProposal("home_win", { ...query, awayCrest: "http://crests.football-data.org/61.png" })).success, false);
});

test("football-data is rejected outside Sports", () => {
  const base = footballProposal("home_win", { matchId: 1 });
  assert.equal(marketProposalSchema.safeParse({ ...base, category: "Economics", sport: undefined }).success, false);
});

test("non-sports markets reject a sport selection", () => {
  assert.equal(marketProposalSchema.safeParse({ ...validProposal(), sport: "football" }).success, false);
});

test("market proposals reject providers whose category is disabled", () => {
  const cases = [
    { category: "Sports", sourceId: "sportmonks", metric: "data.length", query: { date: "2026-11-20" }, sport: "football" },
    { category: "Sports", sourceId: "api-football", metric: "response.length", query: { date: "2026-11-20" }, sport: "football" },
    { category: "Digital Assets", sourceId: "dexscreener", metric: "priceUsd", query: { chain: "ethereum", tokenAddress: PAXG } },
    { category: "Digital Assets", sourceId: "defillama", metric: "tvl", query: { protocol: "ondo-finance" } },
  ];
  for (const item of cases) {
    const base = validProposal();
    const proposal = {
      ...base,
      category: item.category,
      ...(item.sport ? { sport: item.sport } : {}),
      resolutionRule: { ...base.resolutionRule, sourceId: item.sourceId, metric: item.metric, query: item.query },
    };
    assert.equal(marketProposalSchema.safeParse(proposal).success, false, `${item.category}/${item.sourceId} should be disabled`);
  }
  const regionalBase = validProposal();
  const regional = {
    ...regionalBase,
    category: "Regional",
    resolutionRule: { ...regionalBase.resolutionRule, sourceId: "gdelt", metric: "articles.length", query: { search: "Nigeria flood", timespan: "24h", requiredTerms: ["Nigeria", "flood"] } },
  };
  assert.equal(marketProposalSchema.safeParse(regional).success, true, "Regional/gdelt should be enabled");
});

test("Economics markets accept FRED with a series ID and reject it without one", () => {
  const base = validProposal();
  const economics = (query: Record<string, unknown>) => ({
    ...base,
    category: "Economics",
    resolutionRule: { ...base.resolutionRule, sourceId: "fred", metric: "observations.0.value", query },
  });
  assert.equal(marketProposalSchema.safeParse(economics({ seriesId: "DGS10" })).success, true);
  assert.equal(marketProposalSchema.safeParse(economics({})).success, false);
});

test("Economics markets accept ExchangeRate-API pairs and require both currencies", () => {
  const base = validProposal();
  const economics = (query: Record<string, unknown>) => ({
    ...base,
    category: "Economics",
    resolutionRule: { ...base.resolutionRule, sourceId: "exchangerate", metric: "rate", query },
  });
  assert.equal(marketProposalSchema.safeParse(economics({ base: "USD", quote: "NGN" })).success, true);
  assert.equal(marketProposalSchema.safeParse(economics({ base: "USD" })).success, false);
  assert.equal(marketProposalSchema.safeParse(economics({ base: "usd", quote: "NGN" })).success, false);
  const wrongCategory = { ...economics({ base: "USD", quote: "NGN" }), category: "RWA" };
  assert.equal(marketProposalSchema.safeParse(wrongCategory).success, false);
});

test("RWA markets accept DeFiLlama protocol value locked, price and RWA total", () => {
  assert.equal(marketProposalSchema.safeParse(rwaProposal("defillama", "tvl", { protocol: "ondo-finance" })).success, true);
  assert.equal(marketProposalSchema.safeParse(rwaProposal("defillama", "change_7d", { protocol: "ondo-finance" })).success, true);
  assert.equal(marketProposalSchema.safeParse(rwaProposal("defillama", "price", { chain: "ethereum", tokenAddress: PAXG })).success, true);
  assert.equal(marketProposalSchema.safeParse(rwaProposal("defillama", "rwa_total_tvl", {})).success, true);
});

test("RWA DeFiLlama markets require the query fields their metric needs", () => {
  assert.equal(marketProposalSchema.safeParse(rwaProposal("defillama", "tvl", { chain: "ethereum" })).success, false);
  assert.equal(marketProposalSchema.safeParse(rwaProposal("defillama", "price", { chain: "ethereum" })).success, false);
  assert.equal(marketProposalSchema.safeParse(rwaProposal("defillama", "price", { tokenAddress: PAXG })).success, false);
});

test("RWA markets accept DexScreener pool metrics only with a chain and token address", () => {
  for (const metric of ["priceUsd", "liquidity.usd", "volume.h24", "txns.h24", "priceChange.h24"]) {
    assert.equal(marketProposalSchema.safeParse(rwaProposal("dexscreener", metric, { chain: "ethereum", tokenAddress: PAXG })).success, true, metric);
  }
  assert.equal(marketProposalSchema.safeParse(rwaProposal("dexscreener", "volume.h24", { search: "paxg" })).success, false);
  assert.equal(marketProposalSchema.safeParse(rwaProposal("dexscreener", "pairs", { chain: "ethereum", tokenAddress: PAXG })).success, false);
});

test("RWA markets accept CoinGecko tokenized-stock prices (Milestone 3) and still reject other sources", () => {
  assert.equal(marketProposalSchema.safeParse(rwaProposal("coingecko", "market_data.current_price.usd", { coinId: "tesla-xstock", vsCurrency: "usd" })).success, true);
  assert.equal(marketProposalSchema.safeParse(rwaProposal("fred", "price_usd", { seriesId: "X" })).success, false);
});

test("market proposals accept World Bank for Economics", () => {
  const base = validProposal();
  const proposal = {
    ...base,
    category: "Economics",
    resolutionRule: {
      ...base.resolutionRule,
      sourceId: "world-bank",
      metric: "1.0.value",
      query: { country: "NGA", indicator: "FP.CPI.TOTL.ZG" },
    },
  };
  assert.equal(marketProposalSchema.safeParse(proposal).success, true);
});

test("market proposals require provider-specific query parameters", () => {
  const proposal = validProposal();
  proposal.resolutionRule.query.coinId = "";
  assert.equal(marketProposalSchema.safeParse(proposal).success, false);
});

test("market proposals reject metrics not supported by their selected provider", () => {
  const proposal = validProposal();
  proposal.resolutionRule.metric = "response.length";
  assert.equal(marketProposalSchema.safeParse(proposal).success, false);
});

test("manual proposals accept validator-decided human validation while provider proposals remain strict", () => {
  const base = validProposal();
  const manual = {
    ...base,
    resolutionRule: {
      sourceId: "human-validation",
      metric: "market-outcome",
      comparison: "EQUALS",
      targetValue: 1,
      observationTime: base.resolvesAt,
      description: "Validators decide from the official sources and resolution criteria stated in this proposal.",
    },
  };
  assert.equal(manualMarketProposalSchema.safeParse(manual).success, true);
  assert.equal(marketProposalSchema.safeParse(manual).success, false);
  assert.equal(manualMarketProposalSchema.safeParse({
    ...manual,
    resolutionRule: { ...manual.resolutionRule, metric: "price_usd" },
  }).success, false);
});

test("manual validator-decided proposals support all standard market categories", () => {
  const base = validProposal();
  for (const category of ["Digital Assets", "Sports", "Economics", "RWA", "Regional"]) {
    const proposal = {
      ...base,
      category,
      ...(category === "Sports" ? { sport: "football" } : {}),
      resolutionRule: {
        sourceId: "human-validation",
        metric: "market-outcome",
        comparison: "EQUALS",
        targetValue: 1,
        observationTime: base.resolvesAt,
        description: "Validators decide from the official sources and resolution criteria stated in this proposal.",
      },
    };
    assert.equal(manualMarketProposalSchema.safeParse(proposal).success, true, category);
  }
});

test("an AssetClaw Genesis market keeps its card snapshot through the schema", () => {
  const base = validProposal();
  const genesisCard = { kind: "pulse", score: 42, label: "Active", at: new Date().toISOString() };
  const parsed = marketProposalSchema.safeParse({
    ...base,
    question: "Will AssetClaw's Asset Chain Pulse be 30 or higher when this market closes in 24 hours?",
    resolutionRule: {
      ...base.resolutionRule,
      sourceId: "assetclaw",
      metric: "chain_pulse",
      targetValue: 30,
      query: { chain: "assetchain", tokenAddress: "0x518673e084a25c0d2a186794f4da0f87543ac0e2", tokenSymbol: "CLAW", genesisCard },
    },
  });
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
  if (parsed.success) assert.deepEqual(parsed.data.resolutionRule.query?.genesisCard, genesisCard);
});
