import { strict as assert } from "node:assert";
import test from "node:test";
import { bigNbaTeamCount, nbaMetricValue, nbaSeasonFor, parseNbaGame, parseTeamPointsPerGame, safeNbaLogoUrl, selectFeaturedGames, totalPointsLine, type NbaGame } from "./nbaGames.js";

const apiGame = (overrides: Record<string, unknown> = {}) => ({
  id: 9001,
  league: "standard",
  date: { start: "2026-11-17T00:30:00.000Z" },
  stage: 2,
  status: { long: "Finished", short: 3 },
  teams: {
    visitors: { id: 2, name: "Boston Celtics", nickname: "Celtics", code: "BOS", logo: "https://upload.wikimedia.org/wikipedia/commons/8/8f/Boston_Celtics.svg" },
    home: { id: 17, name: "Los Angeles Lakers", nickname: "Lakers", code: "LAL", logo: "https://media.api-sports.io/basketball/teams/17.png" },
  },
  scores: { visitors: { points: 101 }, home: { points: 110 } },
  ...overrides,
});

function game(id: number, home: string, away: string, kickoff: string, status = "Scheduled"): NbaGame {
  return {
    id, kickoff, status, competitionName: "NBA",
    home: { name: home, fullName: home, crest: null }, away: { name: away, fullName: away, crest: null },
  };
}

test("parses an NBA game, preferring the nickname", () => {
  const parsed = parseNbaGame(apiGame());
  assert.equal(parsed?.id, 9001);
  assert.equal(parsed?.home.name, "Lakers");
  assert.equal(parsed?.home.fullName, "Los Angeles Lakers");
  assert.equal(parsed?.away.name, "Celtics");
  assert.equal(parsed?.kickoff, "2026-11-17T00:30:00.000Z");
  assert.equal(parsed?.status, "Finished");
  assert.equal(parsed?.competitionName, "NBA");
  assert.equal(parsed?.home.crest, "https://media.api-sports.io/basketball/teams/17.png");
  assert.equal(parseNbaGame({ response: [apiGame()] })?.id, 9001);
});

test("rejects malformed games and exhibition squads", () => {
  assert.equal(parseNbaGame(null), null);
  assert.equal(parseNbaGame({ response: [] }), null);
  assert.equal(parseNbaGame(apiGame({ id: 0 })), null);
  assert.equal(parseNbaGame(apiGame({ date: { start: "later" } })), null);
  assert.equal(parseNbaGame(apiGame({ teams: { home: {}, visitors: {} } })), null);
  const allStar = apiGame({ teams: { home: { name: "Team LeBron" }, visitors: { name: "Team Giannis" } } });
  assert.equal(parseNbaGame(allStar), null);
});

test("untrusted logo hosts are dropped but the game is kept", () => {
  assert.equal(safeNbaLogoUrl("https://media.api-sports.io/basketball/teams/17.png"), "https://media.api-sports.io/basketball/teams/17.png");
  assert.equal(safeNbaLogoUrl("https://upload.wikimedia.org/wikipedia/commons/8/8f/Boston_Celtics.svg") !== null, true);
  const parsed = parseNbaGame(apiGame({ teams: {
    home: { name: "Los Angeles Lakers", nickname: "Lakers", logo: "https://evil.example/x.png" },
    visitors: { name: "Boston Celtics", nickname: "Celtics", logo: "http://media.api-sports.io/x.png" },
  } }));
  assert.equal(parsed?.home.crest, null);
  assert.equal(parsed?.away.crest, null);
});

test("results come only from a finished game and include overtime", () => {
  assert.equal(nbaMetricValue({ response: [apiGame()] }, "home_win"), 1);
  assert.equal(nbaMetricValue(apiGame(), "away_win"), 0);
  assert.equal(nbaMetricValue(apiGame(), "total_points"), 211);
  const reverse = apiGame({ scores: { visitors: { points: 120 }, home: { points: 118 } } });
  assert.equal(nbaMetricValue(reverse, "home_win"), 0);
  assert.equal(nbaMetricValue(reverse, "away_win"), 1);
});

test("an unfinished, postponed or unscored game gives no result", () => {
  assert.equal(nbaMetricValue(apiGame({ status: { long: "In Play" } }), "home_win"), null);
  assert.equal(nbaMetricValue(apiGame({ status: { long: "Scheduled" } }), "home_win"), null);
  assert.equal(nbaMetricValue(apiGame({ status: { long: "Postponed" } }), "home_win"), null);
  assert.equal(nbaMetricValue(apiGame({ scores: { visitors: { points: null }, home: { points: null } } }), "home_win"), null);
  assert.equal(nbaMetricValue(apiGame({ scores: { visitors: { points: 100 }, home: { points: 100 } } }), "home_win"), null);
  assert.equal(nbaMetricValue(apiGame(), "draw"), null);
  assert.equal(nbaMetricValue({ response: [] }, "home_win"), null);
});

test("counts big NBA teams", () => {
  assert.equal(bigNbaTeamCount(game(1, "Los Angeles Lakers", "Boston Celtics", "x")), 2);
  assert.equal(bigNbaTeamCount(game(1, "Los Angeles Lakers", "Charlotte Hornets", "x")), 1);
  assert.equal(bigNbaTeamCount(game(1, "Charlotte Hornets", "Washington Wizards", "x")), 0);
});

const now = Date.parse("2026-11-16T12:00:00Z");
const base = {
  now, minLeadMinutes: 360, lookaheadHours: 48, perDay: 2, existingPerDay: new Map<string, number>(),
  minBigTeams: 0, excludeIds: new Set<number>(),
};

test("every game qualifies at minBigTeams 0 and big-team games come first within a day quota", () => {
  const games = [
    game(1, "Charlotte Hornets", "Washington Wizards", "2026-11-17T00:00:00Z"),
    game(2, "Los Angeles Lakers", "Boston Celtics", "2026-11-17T02:00:00Z"),
    game(3, "Miami Heat", "Orlando Magic", "2026-11-17T01:00:00Z"),
    game(4, "Utah Jazz", "Portland Trail Blazers", "2026-11-17T01:30:00Z"),
  ];
  assert.deepEqual(selectFeaturedGames(games, base).map((g) => g.id), [2, 3]);
  assert.deepEqual(selectFeaturedGames(games, { ...base, perDay: 10 }).map((g) => g.id), [2, 3, 1, 4]);
});

test("a stricter big-team rule, quotas already used, lead time and non-scheduled games are respected", () => {
  const games = [
    game(1, "Charlotte Hornets", "Washington Wizards", "2026-11-17T00:00:00Z"),
    game(2, "Los Angeles Lakers", "Boston Celtics", "2026-11-17T02:00:00Z"),
    game(3, "Miami Heat", "Orlando Magic", "2026-11-16T14:00:00Z"),
    game(4, "Denver Nuggets", "Utah Jazz", "2026-11-19T20:00:00Z"),
    game(5, "Phoenix Suns", "Dallas Mavericks", "2026-11-17T03:00:00Z", "In Play"),
  ];
  assert.deepEqual(selectFeaturedGames(games, { ...base, perDay: 10, minBigTeams: 2 }).map((g) => g.id), [2]);
  assert.deepEqual(selectFeaturedGames(games, { ...base, perDay: 10 }).map((g) => g.id), [2, 1]);
  assert.deepEqual(selectFeaturedGames(games, { ...base, existingPerDay: new Map([["2026-11-17", 1]]) }).map((g) => g.id), [2]);
  assert.deepEqual(selectFeaturedGames(games, { ...base, perDay: 10, excludeIds: new Set([2]) }).map((g) => g.id), [1]);
});

test("the NBA season is named by its starting year", () => {
  assert.equal(nbaSeasonFor(Date.parse("2026-11-18T00:00:00Z")), 2026);
  assert.equal(nbaSeasonFor(Date.parse("2027-03-01T00:00:00Z")), 2026);
  assert.equal(nbaSeasonFor(Date.parse("2026-10-02T00:00:00Z")), 2026);
});

test("a team's points per game comes from its season totals", () => {
  assert.equal(parseTeamPointsPerGame({ response: [{ games: 10, points: 1182 }] }), 118.2);
  assert.equal(parseTeamPointsPerGame({ response: [{ games: 2, points: 230 }] }), null, "too few games");
  assert.equal(parseTeamPointsPerGame({ response: [] }), null);
  assert.equal(parseTeamPointsPerGame({ response: [{ games: 10, points: "1182" }] }), null);
  assert.equal(parseTeamPointsPerGame(null), null);
});

test("each game's points line is both averages added, on the nearest half point", () => {
  assert.equal(totalPointsLine(118.2, 113.6), 231.5);
  assert.equal(totalPointsLine(115.1, 116.0), 231.5);
  assert.equal(totalPointsLine(110, 110), 220.5);
  assert.equal(totalPointsLine(40, 50), null);
});
