import { strict as assert } from "node:assert";
import test from "node:test";
import { selectProvidersForMarket } from "./marketProviderRouter.js";

test("selects only digital asset providers for Digital Assets markets", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "Digital Assets" }), ["coingecko", "assetchain", "assetclaw", "assetchain-network", "coinmarketcap"]);
});

test("selects only RWA providers for RWA markets", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "RWA" }), ["defillama", "dexscreener", "coinmarketcap-rwa", "rwapipe", "coingecko", "fred", "official-release", "ngnmarket", "mansa"]);
});

test("selects football-data, api-nba and api-american-football for Sports markets", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "Sports" }), ["football-data", "api-nba", "api-american-football", "livetennisapi", "api-mma", "api-rugby", "cricketdata", "jolpica-f1", "highlightly-soccer", "highlightly-nhl", "highlightly-ncaab"]);
  assert.deepEqual(selectProvidersForMarket({ category: "Sports", sourceId: "API-American-Football" }), ["api-american-football"]);
  assert.deepEqual(selectProvidersForMarket({ category: "Sports", sourceId: "API-NBA" }), ["api-nba"]);
  assert.deepEqual(selectProvidersForMarket({ category: "Sports", sourceId: "Football-Data" }), ["football-data"]);
});

test("selects only economic providers for Economics markets", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "Economics" }), ["world-bank", "fred", "exchangerate", "bls", "official-release", "imf"]);
});

test("selects only regional providers for Regional markets", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "Regional" }), ["gdelt", "open-meteo", "world-bank", "exchangerate", "official-release", "usgs", "nasa-firms", "wikipedia", "afriflux"]);
});

test("a market sourceId narrows execution to one approved provider", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "RWA", sourceId: "defillama" }), ["defillama"]);
  assert.deepEqual(selectProvidersForMarket({ category: "RWA", sourceId: "DexScreener" }), ["dexscreener"]);
  assert.deepEqual(selectProvidersForMarket({ category: "Economics", sourceId: "FRED" }), ["fred"]);
  assert.deepEqual(selectProvidersForMarket({ category: "Economics", sourceId: "ExchangeRate" }), ["exchangerate"]);
});

test("rejects providers outside the market category allowlist", () => {
  assert.throws(() => selectProvidersForMarket({ category: "RWA", sourceId: "bls" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "Sports", sourceId: "fred" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "Sports", sourceId: "api-football" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "Sports", sourceId: "sportmonks" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "Digital Assets", sourceId: "football-data" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "Digital Assets", sourceId: "dexscreener" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "Digital Assets", sourceId: "defillama" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "Economics", sourceId: "coingecko" }), /not approved/);
  assert.throws(() => selectProvidersForMarket({ category: "RWA", sourceId: "exchangerate" }), /not approved/);
});
