import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { bigClubCount, footballDataMetricValue, goalsLine, isBigEvent, recentGoalsByTeam, selectFeaturedMatches, type FootballMatch } from "./footballDataMatches.js";
import { nbaMetricValue, nbaTeamLine } from "./nbaGames.js";
import { nflMetricValue } from "./nflGames.js";

let generator: typeof import("./marketProposalGenerator.js");
const originalDatabaseUrl = process.env.DATABASE_URL;
before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  generator = await import("./marketProposalGenerator.js");
});
after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const finished = (home: number, away: number, ht: [number, number]) => ({
  match: { status: "FINISHED", score: { duration: "REGULAR", fullTime: { home, away }, halfTime: { home: ht[0], away: ht[1] } } },
});

test("football match card metrics: half-time leads (level is NO) and clean sheet", () => {
  assert.equal(footballDataMetricValue(finished(2, 1, [1, 0]), "home_lead_ht"), 1);
  assert.equal(footballDataMetricValue(finished(2, 1, [1, 1]), "home_lead_ht"), 0);
  assert.equal(footballDataMetricValue(finished(2, 1, [1, 1]), "away_lead_ht"), 0);
  assert.equal(footballDataMetricValue(finished(2, 0, [0, 0]), "clean_sheet"), 1);
  assert.equal(footballDataMetricValue(finished(2, 1, [0, 0]), "clean_sheet"), 0);
  assert.equal(footballDataMetricValue(finished(1, 1, [0, 0]), "home_win"), 0, "a draw is NO");
});

test("the goals line comes from recent matches, never a fixed 2.5", () => {
  assert.equal(goalsLine([3, 4, 2, 3], [2, 3, 3], null), 2.5);
  assert.equal(goalsLine([4, 4, 4], [3, 3, 4], null), 3.5);
  assert.equal(goalsLine([1], [2], 2.7), 2.5, "falls back to the league average");
  assert.equal(goalsLine([], [], null), null);
  const raw = [
    { status: "FINISHED", utcDate: "2026-11-01T15:00:00Z", homeTeam: { name: "Arsenal FC" }, awayTeam: { name: "Chelsea FC" }, score: { duration: "REGULAR", fullTime: { home: 2, away: 1 } } },
    { status: "SCHEDULED", utcDate: "2026-11-02T15:00:00Z", homeTeam: { name: "Arsenal FC" }, awayTeam: { name: "Spurs" }, score: {} },
  ];
  assert.deepEqual(recentGoalsByTeam(raw).byTeam.get("arsenal fc"), [3]);
});

test("big clubs trimmed (no Sevilla v Alavés), and big events open early", () => {
  const team = (name: string) => ({ name, fullName: name, crest: null });
  assert.equal(bigClubCount({ home: team("Sevilla FC"), away: team("Deportivo Alavés") }), 0);
  assert.equal(bigClubCount({ home: team("Valencia CF"), away: team("Real Betis") }), 0);
  assert.equal(bigClubCount({ home: team("Real Madrid CF"), away: team("Arsenal FC") }), 2);
  assert.equal(isBigEvent({ competitionCode: "CL", stage: "LAST_16" }), true);
  assert.equal(isBigEvent({ competitionCode: "CL", stage: "LEAGUE_STAGE" }), false);
  const now = Date.parse("2026-12-01T00:00:00Z");
  const match = (id: number, code: string, stage: string, days: number, home = "Brighton", away = "Everton"): FootballMatch => ({
    id, kickoff: new Date(now + days * 86_400_000).toISOString(), status: "TIMED", competitionCode: code, competitionName: code, stage,
    home: team(home), away: team(away),
  });
  const picks = selectFeaturedMatches([match(1, "PL", "REGULAR_SEASON", 1), match(2, "PL", "REGULAR_SEASON", 5), match(3, "CL", "FINAL", 5),
    match(4, "PD", "REGULAR_SEASON", 1, "Sevilla FC", "Deportivo Alavés")], {
    now, minLeadMinutes: 60, lookaheadHours: 48, bigEventLookaheadHours: 168, perDay: 30, existingPerDay: new Map(), minBigClubs: 1, excludeIds: new Set(),
  });
  assert.deepEqual(picks.map((item) => item.id).sort(), [1, 3], "every Premier League match within 2 days, finals within 7, no Sevilla v Alavés");
});

test("NBA and NFL card metrics", () => {
  const nba = { status: { long: "Finished" }, scores: { home: { points: 118, linescore: ["30", "28", "30", "20", "10"] }, visitors: { points: 112, linescore: ["25", "27", "30", "20", "10"] } } };
  assert.equal(nbaMetricValue({ response: [nba] }, "overtime") ?? nbaMetricValue(nba, "overtime"), 1);
  assert.equal(nbaMetricValue({ response: [nba] }, "first_half_points") ?? nbaMetricValue(nba, "first_half_points"), 110);
  assert.equal(nbaTeamLine("home_points", 114.2, 110), 114.5);
  assert.equal(nbaTeamLine("first_half_points", 113, 110), 111.5);
  const nfl = { game: { status: { short: "FT" } }, scores: { home: { quarter_1: 7, quarter_2: 3, total: 24 }, away: { quarter_1: 7, quarter_2: 3, total: 20 } } };
  assert.equal(nflMetricValue({ response: [nfl] }, "home_lead_ht") ?? nflMetricValue(nfl, "home_lead_ht"), 0, "level at half-time is NO");
});

test("every sports template passes; tennis runs on the free plan (owner, 16 Dec 2026)", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
  const sports = all.filter((template) => template.category === "Sports");
  assert.equal(generator.parseGenerationTemplates(JSON.stringify(sports)).length, sports.length);
  assert.equal(sports.filter((template) => template.sourceId === "football-data").length, 7);
  assert.ok(sports.every((template) => template.targetValue !== 2.5), "no fixed goals line");
  assert.deepEqual([...generator.PAID_LATER_SOURCES], []);
});

test("validator load: at most 8 football matches, 4 NBA games and 2 NFL games a day (owner's decision, option A)", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<{ sourceId: string; category: string; fixtures?: { maxPerDay?: number } }>;
  const cap = (source: string) => [...new Set(all.filter((t) => t.category === "Sports" && t.sourceId === source).map((t) => t.fixtures?.maxPerDay))];
  assert.deepEqual(cap("football-data"), [8]);
  assert.deepEqual(cap("api-nba"), [4]);
  assert.deepEqual(cap("api-american-football"), [2]);
});
