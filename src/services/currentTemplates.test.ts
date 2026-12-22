import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isCurrentTemplateId, matchesCurrentTemplate, parseTemplateKeys } from "./currentTemplates.js";

const templates = parseTemplateKeys(readFileSync("config/market-generation-templates.json", "utf8"));

test("football: the match-card markets are current; draw is not", () => {
  const match = { matchId: 1, homeTeam: "Lazio", awayTeam: "Lecce" };
  assert.equal(matchesCurrentTemplate({ sourceId: "football-data", metric: "home_win", query: match }, templates), true);
  assert.equal(matchesCurrentTemplate({ sourceId: "football-data", metric: "total_goals", query: match }, templates), true);
  assert.equal(matchesCurrentTemplate({ sourceId: "football-data", metric: "both_teams_score", query: match }, templates), true);
  assert.equal(matchesCurrentTemplate({ sourceId: "football-data", metric: "draw", query: match }, templates), false);
  assert.equal(matchesCurrentTemplate({ sourceId: "football-data", metric: "away_win", query: match }, templates), true);
  assert.equal(matchesCurrentTemplate({ sourceId: "football-data", metric: "clean_sheet", query: match }, templates), true);
});

test("NBA: the match-card markets are current", () => {
  assert.equal(matchesCurrentTemplate({ sourceId: "api-nba", metric: "home_win", query: { gameId: 1 } }, templates), true);
  // Points markets were dropped (owner, 22 Dec 2026): the free plan cannot set their line.
  assert.equal(matchesCurrentTemplate({ sourceId: "api-nba", metric: "total_points", query: { gameId: 1 } }, templates), false);
  assert.equal(matchesCurrentTemplate({ sourceId: "api-nba", metric: "away_win", query: { gameId: 1 } }, templates), true);
});

test("removed coin and RWA markets are not current", () => {
  // Bitcoin's daily and weekly price markets were dropped (owner, 22 Dec 2026); tokenized stocks stay.
  assert.equal(matchesCurrentTemplate({ sourceId: "coingecko", metric: "market_data.current_price.usd", query: { coinId: "tesla-xstock", vsCurrency: "usd", snapshot: 1 } }, templates), true);
  assert.equal(matchesCurrentTemplate({ sourceId: "coingecko", metric: "market_data.current_price.usd", query: { coinId: "wicrypt", vsCurrency: "usd" } }, templates), false);
  assert.equal(matchesCurrentTemplate({ sourceId: "defillama", metric: "change_7d", query: {} }, templates), false);
  assert.equal(isCurrentTemplateId("shalom-market-cap", templates), false);
  assert.equal(isCurrentTemplateId("wnt-above-spot-plus-2", templates), false);
  assert.equal(isCurrentTemplateId("football-home-win", templates), true);
});
