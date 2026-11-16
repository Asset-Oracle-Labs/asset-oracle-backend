import test from "node:test";
import assert from "node:assert/strict";
import { marketProposalSchema } from "./marketValidation.js";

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

test("sports markets are rejected while the Sports provider route is disabled", () => {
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

test("non-sports markets reject a sport selection", () => {
  assert.equal(marketProposalSchema.safeParse({ ...validProposal(), sport: "football" }).success, false);
});

test("market proposals reject providers whose category is disabled", () => {
  const cases = [
    { category: "Regional", sourceId: "gdelt", metric: "articles.length", query: { search: "Nigeria flood", timespan: "24h", requiredTerms: ["Nigeria", "flood"] } },
    { category: "Sports", sourceId: "sportmonks", metric: "data.length", query: { date: "2026-11-20" }, sport: "football" },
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

test("RWA markets reject CoinGecko", () => {
  assert.equal(marketProposalSchema.safeParse(rwaProposal("coingecko", "price_usd", { coinId: "pax-gold" })).success, false);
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
