import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildDecideDigest, officialSourceUrl } from "./botDigests.js";
import {
  HIGHLIGHTLY_SOCCER_COMPETITIONS, gameScores, highlightlyNcaabMetricValue, highlightlyNhlMetricValue,
  highlightlySoccerMetricValue, parseNcaabGames, parseNhlGames, parseSoccerMatches, pickLeagueId,
} from "./highlightly.js";
import { pickPoolApy } from "./rwaDataProviders.js";

const templates = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
const extras = JSON.parse(readFileSync("config/market-generation-templates.mainnet-extra.json", "utf8")) as Array<Record<string, unknown>>;
const ids = new Set([...templates, ...extras].map((template) => String(template.id)));

test("owner's market sets (22 Dec 2026): crypto, FX and sports types that were dropped stay out", () => {
  for (const id of ["btc-above-spot-plus-2", "eth-week-above-plus-5", "btc-vs-gold-week", "btc-year-end-above-today", "usdt-volume",
    "assetchain-usdt-transfers-busier", "assetchain-discovered-median-price-higher", "fx-usd-egp-next-day", "fx-gbp-ngn-next-day",
    "f1-driver-win", "rugby-winner", "cricket-winner", "nba-total-points", "nfl-total-points", "dai-volume"]) {
    assert.equal(ids.has(id), false, id);
  }
  const stablecoins = templates.filter((template) => String(template.id).endsWith("-supply-grows-24h")).map((template) => template.id).sort();
  assert.deepEqual(stablecoins, ["cngn-supply-grows-24h", "ghsm-supply-grows-24h", "kesm-supply-grows-24h", "usdc-supply-grows-24h", "usdt-supply-grows-24h", "zarp-supply-grows-24h"]);
  const fx = templates.filter((template) => String(template.id).startsWith("fx-")).map((template) => template.id);
  assert.equal(fx.length, 12); // EUR/USD, GBP/USD and the dollar in NGN, GHS, KES and ZAR, both directions
  assert.ok(ids.has("fx-naira-vs-cedi-next-day") && ids.has("fx-naira-vs-rand-next-day"));
});

test("RWA additions: gold, silver, oil, US petrol and four savings rates, weekly; Ondo reads its treasuries protocol", () => {
  for (const id of ["xaut-gold-week-higher", "kag-silver-week-higher", "wti-oil-week-higher", "brent-oil-week-higher", "us-petrol-week-higher",
    "aave-usdc-rate-week-higher", "sky-savings-rate-week-higher", "ethena-susde-rate-week-higher", "lido-staking-rate-week-higher"]) {
    const template = templates.find((item) => item.id === id)!;
    assert.ok(template, id);
    assert.equal(template.category, "RWA");
    assert.equal(template.closeAfterMinutes, 10080);
    assert.equal(template.refundIfUnchanged, true);
  }
  // Ondo's DeFiLlama markets were removed (owner, 24 Dec 2026): DeFiLlama no longer reports a value for Ondo.
  assert.equal(templates.some((item) => String(item.id).startsWith("ondo-tvl-")), false);
});

test("DeFiLlama yields: the newest daily APY at or before the time, refused when stale", () => {
  const chart = { status: "success", data: [
    { timestamp: "2026-12-20T00:00:00.000Z", apy: 3.7 },
    { timestamp: "2026-12-21T00:00:00.000Z", apy: 3.81234 },
    { timestamp: "2026-12-23T00:00:00.000Z", apy: 9 },
  ] };
  const reading = pickPoolApy(chart, "aa70268e-4b52-42bf-a116-608b370f9501", Date.parse("2026-12-22T12:00:00Z"));
  assert.equal(reading.pool_apy, 3.8123);
  assert.equal(reading.observed_at, "2026-12-21T00:00:00.000Z");
  assert.throws(() => pickPoolApy(chart, "x", Date.parse("2026-12-30T00:00:00Z")), /three days/);
});

test("validator vote messages link each market's official source; only plain https links pass", () => {
  assert.equal(officialSourceUrl({ officialUrl: "https://www.cbn.gov.ng/MonetaryPolicy/calendar.html" }), "https://www.cbn.gov.ng/MonetaryPolicy/calendar.html");
  assert.equal(officialSourceUrl({ officialUrl: "http://example.com" }), null);
  assert.equal(officialSourceUrl({ officialUrl: "javascript:alert(1)" }), null);
  assert.equal(officialSourceUrl({}), null);
  const text = buildDecideDigest([
    { marketId: "12", question: "Will the CBN hold?", voteByMs: Date.parse("2027-02-25T13:00:00Z"), officialUrl: "https://www.cbn.gov.ng/MonetaryPolicy/calendar.html" },
    { marketId: "13", question: "A proposal", voteByMs: Date.parse("2027-02-25T13:00:00Z") },
  ]);
  assert.match(text, /#12: <a href="https:\/\/www\.cbn\.gov\.ng\/MonetaryPolicy\/calendar\.html">check the official source<\/a>/);
  assert.doesNotMatch(text, /#13: <a/);
});

test("Highlightly soccer: league lookup, upcoming matches, FA Cup big clubs only, regular-time results", () => {
  const faCup = HIGHLIGHTLY_SOCCER_COMPETITIONS.find((competition) => competition.key === "fa-cup")!;
  assert.equal(pickLeagueId({ data: [{ id: 5, name: "FA Cup", country: { code: "GB" } }] }, faCup), 5);
  assert.equal(pickLeagueId({ data: [{ id: 6, name: "FA Cup", country: { code: "NG" } }] }, faCup), null);
  const raw = { data: [
    { id: 1, date: "2027-01-10T15:00:00.000Z", homeTeam: { name: "Arsenal" }, awayTeam: { name: "Portsmouth" }, league: { name: "FA Cup" }, state: { description: "Not started" } },
    { id: 2, date: "2027-01-10T15:00:00.000Z", homeTeam: { name: "Barnet" }, awayTeam: { name: "Wigan" }, league: { name: "FA Cup" }, state: { description: "Not started" } },
    { id: 3, date: "2027-01-10T15:00:00.000Z", homeTeam: { name: "Chelsea" }, awayTeam: { name: "Leeds" }, league: { name: "FA Cup" }, state: { description: "Second half" } },
  ] };
  assert.deepEqual(parseSoccerMatches(raw, faCup).map((fixture) => fixture.id), [1]);
  const finished = (score: string, description = "Finished") => [{ id: 1, state: { description, score: { current: score } } }];
  assert.equal(highlightlySoccerMetricValue(finished("2 - 1"), "home_win"), 1);
  assert.equal(highlightlySoccerMetricValue(finished("2 - 1"), "away_win"), 0);
  assert.equal(highlightlySoccerMetricValue(finished("2 - 1"), "both_teams_score"), 1);
  assert.equal(highlightlySoccerMetricValue(finished("0 - 0"), "clean_sheet"), 1);
  // Extra time or penalties: the score includes extra time, so validators settle it.
  assert.equal(highlightlySoccerMetricValue(finished("2 - 1", "Finished after extra time"), "home_win"), null);
  assert.equal(highlightlySoccerMetricValue(finished("2 - 1", "Second half"), "home_win"), null);
});

test("Highlightly NHL and college basketball: upcoming games, final result, overtime from the regulation periods", () => {
  const nhl = parseNhlGames({ data: [
    { id: 9, league: "NHL", date: "2027-01-05T00:00:00.000Z", homeTeam: { displayName: "Toronto Maple Leafs" }, awayTeam: { displayName: "Boston Bruins" }, state: { description: "Scheduled" } },
    { id: 10, league: "NCAA", date: "2027-01-05T00:00:00.000Z", homeTeam: { displayName: "A" }, awayTeam: { displayName: "B" }, state: { description: "Scheduled" } },
  ] });
  assert.deepEqual(nhl.map((game) => [game.id, game.home.name]), [[9, "Toronto Maple Leafs"]]);
  const game = { state: { description: "Finished", score: { current: "3 - 2", firstPeriod: "1 - 0", secondPeriod: "0 - 1", thirdPeriod: "1 - 1", overtimePeriod: "1 - 0" } } };
  assert.equal(highlightlyNhlMetricValue(game, "home_win"), 1);
  assert.equal(highlightlyNhlMetricValue(game, "overtime"), 1);
  const college = parseNcaabGames({ data: [
    { id: 20, league: "NCAA", date: "2027-01-05T00:00:00.000Z", homeTeam: { displayName: "Small State" }, awayTeam: { displayName: "Tiny Tech" }, state: { description: "Scheduled" } },
    { id: 21, league: "NCAA", date: "2027-01-05T02:00:00.000Z", homeTeam: { displayName: "Duke Blue Devils" }, awayTeam: { displayName: "North Carolina Tar Heels" }, state: { description: "Scheduled" } },
  ] });
  assert.equal([...college].sort((a, b) => b.priority - a.priority)[0]!.id, 21);
  const basketball = { state: { description: "Finished", score: { homeTeam: [35, 40, 8], awayTeam: [38, 37, 5] } } };
  assert.deepEqual(gameScores(basketball.state.score)?.final, [83, 80]);
  assert.equal(highlightlyNcaabMetricValue(basketball, "home_win"), 1);
  assert.equal(highlightlyNcaabMetricValue(basketball, "away_win"), 0);
});

test("African releases: CBN, SARB, NBS, KNBS and Stats SA markets are Economics, validator-decided, with their official page", () => {
  for (const id of ["cbn-mpc-rate-hold", "sarb-mpc-rate-cut", "nbs-ng-inflation-higher", "knbs-ke-inflation-higher", "statssa-za-inflation-higher"]) {
    const template = extras.find((item) => item.id === id)!;
    assert.equal(template.category, "Economics", id);
    assert.equal(template.sourceId, "official-release", id);
    assert.match(String((template.query as { officialUrl?: string }).officialUrl), /^https:\/\//, id);
  }
});

test("Wealth: lines are set for the coming week (this week on a Monday), in billions with at most two decimals", async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  const { lagosWeekMonday, wealthTargetWeek, validLine, lineText, WEALTH_PEOPLE, WEALTH_GROUPS } = await import("./wealthLines.js");
  // Tue 22 Dec 2026 in Lagos: this week started Mon 21 Dec; lines are for Mon 28 Dec.
  assert.equal(lagosWeekMonday(Date.parse("2026-12-22T20:00:00Z")), "2026-12-21");
  assert.equal(wealthTargetWeek(Date.parse("2026-12-22T20:00:00Z")), "2026-12-28");
  // Sunday 23:30 UTC is already Monday 00:30 in Lagos: that Monday's week.
  assert.equal(wealthTargetWeek(Date.parse("2026-12-27T23:30:00Z")), "2026-12-28");
  assert.equal(validLine("28.6"), 28.6);
  assert.equal(validLine(1.25), 1.25);
  assert.equal(validLine(1.255), null);
  assert.equal(validLine(0), null);
  assert.equal(validLine("abc"), null);
  assert.equal(lineText(28.6), "$28.6 billion");
  // Owner, 26 Dec 2026: 17 people in three groups, each with a template that links their own Forbes profile.
  assert.equal(WEALTH_PEOPLE.length, 17);
  assert.equal(new Set(WEALTH_PEOPLE.map((person) => person.key)).size, 17);
  assert.deepEqual(
    WEALTH_GROUPS.map((group) => WEALTH_PEOPLE.filter((person) => person.group === group).length),
    [5, 6, 6],
  );
  const wealth = templates.filter((template) => String(template.id).startsWith("wealth-"));
  // Taken off the list by the owner (26 Dec 2026).
  for (const removed of ["naguib-sawiris", "nassef-sawiris", "nicky-oppenheimer", "michiel-le-roux", "mohammed-dewji", "jannie-mouton", "warren-buffett", "mohamed-mansour", "johann-rupert"]) {
    assert.ok(!WEALTH_PEOPLE.some((person) => (person.key as string) === removed), removed);
    assert.ok(!wealth.some((template) => template.id === `wealth-${removed}-week`), removed);
  }
  assert.equal(wealth.length, 17);
  for (const person of WEALTH_PEOPLE) {
    assert.match(person.forbesUrl, /^https:\/\/www\.forbes\.com\/profile\/[a-z-]+\/$/, person.key);
    const template = wealth.find((item) => item.id === `wealth-${person.key}-week`);
    assert.ok(template, `no template for ${person.key}`);
    assert.equal(template.sourceId, "official-release");
    assert.equal(template.category, "RWA");
    assert.equal(template.openOnLagosWeekday, 1);
    assert.deepEqual(template.supportLine, { key: person.key });
    assert.equal((template.query as { officialUrl: string }).officialUrl, person.forbesUrl, person.key);
    assert.match(String(template.question), /\{\{line\}\}/);
    assert.ok(String(template.question).includes(person.name), person.key);
  }
});
