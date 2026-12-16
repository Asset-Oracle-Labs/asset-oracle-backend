import assert from "node:assert/strict";
import test from "node:test";
import {
  bigNflTeamCount,
  nflMetricValue,
  nflPointsLine,
  nflSeasonFor,
  parseNflGame,
  parseNflStandings,
  selectFeaturedNflGames,
  type NflGame,
} from "./nflGames.js";

const KICKOFF = Date.parse("2026-12-06T18:00:00Z");

/** One game as API-Sports American Football returns it inside `response`. */
function rawGame(overrides: { id?: number; status?: string; stage?: string; ts?: number; home?: number | null; away?: number | null; homeName?: string; awayName?: string } = {}) {
  return {
    game: {
      id: overrides.id ?? 9001,
      stage: overrides.stage ?? "Regular Season",
      week: "Week 14",
      date: { timezone: "UTC", date: "2026-12-06", time: "18:00", timestamp: (overrides.ts ?? KICKOFF) / 1000 },
      status: { short: overrides.status ?? "NS", long: "Not Started", timer: null },
    },
    league: { id: 1, name: "NFL", season: "2026" },
    teams: {
      home: { id: 15, name: overrides.homeName ?? "Kansas City Chiefs", logo: "https://media.api-sports.io/american-football/teams/15.png" },
      away: { id: 7, name: overrides.awayName ?? "Buffalo Bills", logo: "https://media.api-sports.io/american-football/teams/7.png" },
    },
    scores: {
      home: { quarter_1: 7, quarter_2: 3, quarter_3: 7, quarter_4: 7, overtime: null, total: overrides.home === undefined ? 24 : overrides.home },
      away: { quarter_1: 3, quarter_2: 7, quarter_3: 0, quarter_4: 7, overtime: null, total: overrides.away === undefined ? 17 : overrides.away },
    },
  };
}

test("parses a game: kickoff from the timestamp, both teams, logos from API-Sports", () => {
  const game = parseNflGame(rawGame())!;
  assert.equal(game.id, 9001);
  assert.equal(game.kickoff, "2026-12-06T18:00:00.000Z");
  assert.equal(game.status, "NS");
  assert.equal(game.home.name, "Kansas City Chiefs");
  assert.equal(game.away.name, "Buffalo Bills");
  assert.equal(game.homeId, 15);
  assert.match(game.home.crest ?? "", /^https:\/\/media\.api-sports\.io\//);
  // A lookup reply ({ response: [game] }) parses the same way.
  assert.equal(parseNflGame({ response: [rawGame()] })?.id, 9001);
});

test("rejects Pro Bowl squads and malformed games", () => {
  assert.equal(parseNflGame(rawGame({ homeName: "AFC", awayName: "NFC" })), null);
  assert.equal(parseNflGame({ game: { id: 1 } }), null);
  assert.equal(parseNflGame(null), null);
});

test("metrics only for a finished game, overtime included", () => {
  assert.equal(nflMetricValue(rawGame({ status: "NS", home: null, away: null }), "home_win"), null);
  assert.equal(nflMetricValue(rawGame({ status: "Q4" }), "home_win"), null);
  assert.equal(nflMetricValue(rawGame({ status: "PST" }), "home_win"), null);
  assert.equal(nflMetricValue(rawGame({ status: "CANC" }), "total_points"), null);
  assert.equal(nflMetricValue(rawGame({ status: "FT" }), "home_win"), 1);
  assert.equal(nflMetricValue(rawGame({ status: "FT" }), "away_win"), 0);
  assert.equal(nflMetricValue(rawGame({ status: "AOT", home: 27, away: 30 }), "home_win"), 0);
  assert.equal(nflMetricValue(rawGame({ status: "FT" }), "total_points"), 41);
  assert.equal(nflMetricValue(rawGame({ status: "FT" }), "home_points"), 24);
  assert.equal(nflMetricValue(rawGame({ status: "FT" }), "away_points"), 17);
  assert.equal(nflMetricValue({ response: [rawGame({ status: "FT" })] }, "home_win"), 1);
});

test("a tie after overtime: neither team won", () => {
  const tie = rawGame({ status: "AOT", home: 20, away: 20 });
  assert.equal(nflMetricValue(tie, "home_win"), 0);
  assert.equal(nflMetricValue(tie, "away_win"), 0);
  assert.equal(nflMetricValue(tie, "total_points"), 40);
});

test("season: early-year playoff games belong to the previous season", () => {
  assert.equal(nflSeasonFor(Date.parse("2026-12-06T18:00:00Z")), 2026);
  assert.equal(nflSeasonFor(Date.parse("2027-01-17T18:00:00Z")), 2026);
  assert.equal(nflSeasonFor(Date.parse("2027-02-07T23:30:00Z")), 2026);
  assert.equal(nflSeasonFor(Date.parse("2027-09-10T00:20:00Z")), 2027);
});

function game(id: number, hoursAhead: number, homeName: string, awayName: string, status = "NS", stage = "Regular Season"): NflGame {
  return parseNflGame(rawGame({ id, ts: KICKOFF + (hoursAhead - 48) * 3_600_000, homeName, awayName, status, stage }))!;
}

test("selection: upcoming regular-season games only, big teams first, per-day cap", () => {
  const now = KICKOFF - 48 * 3_600_000;
  const games = [
    game(1, 48, "Jacksonville Jaguars", "Tennessee Titans"),
    game(2, 48.5, "Kansas City Chiefs", "Buffalo Bills"),
    game(3, 49, "Dallas Cowboys", "New York Giants"),
    game(4, 2, "Detroit Lions", "Chicago Bears"),            // too soon
    game(5, 48, "Green Bay Packers", "Minnesota Vikings", "Q1"), // already started
    game(6, 48, "Philadelphia Eagles", "New York Jets", "NS", "Pre Season"),
    game(7, 200, "Baltimore Ravens", "Pittsburgh Steelers"), // beyond the look-ahead
  ];
  const picks = selectFeaturedNflGames(games, {
    now, minLeadMinutes: 360, lookaheadHours: 96, perDay: 2, existingPerDay: new Map(), minBigTeams: 0, excludeIds: new Set(),
  });
  assert.deepEqual(picks.map((g) => g.id), [2, 3]);
  assert.equal(bigNflTeamCount(games[1]), 2);
  assert.equal(bigNflTeamCount(games[0]), 0);
});

test("selection: respects existing markets and the big-team minimum", () => {
  const now = KICKOFF - 48 * 3_600_000;
  const games = [game(2, 48.5, "Kansas City Chiefs", "Buffalo Bills"), game(1, 48, "Jacksonville Jaguars", "Tennessee Titans")];
  const picks = selectFeaturedNflGames(games, {
    now, minLeadMinutes: 360, lookaheadHours: 96, perDay: 5, existingPerDay: new Map(), minBigTeams: 1, excludeIds: new Set([2]),
  });
  assert.deepEqual(picks, []);
});

test("standings give each team's scoring per game; points lines on the half point", () => {
  const standings = {
    response: [
      { team: { id: 15, name: "Kansas City Chiefs" }, won: 9, lost: 3, ties: 0, points: { for: 312, against: 228, difference: 84 } },
      { team: { id: 7, name: "Buffalo Bills" }, won: 8, lost: 4, ties: 0, points: { for: 300, against: 240, difference: 60 } },
      { team: { id: 3, name: "Early team" }, won: 1, lost: 1, ties: 0, points: { for: 40, against: 30, difference: 10 } },
    ],
  };
  const forms = parseNflStandings(standings);
  assert.equal(forms.size, 2); // fewer than 3 games: left out
  assert.deepEqual(forms.get(15), { scoredPerGame: 26, allowedPerGame: 19 });
  // Home expected (26 + 20) / 2 = 23; away expected (25 + 19) / 2 = 22.
  assert.equal(nflPointsLine("total_points", forms.get(15), forms.get(7)), 45.5); // 45 exactly goes up to 45.5
  assert.equal(nflPointsLine("home_points", forms.get(15), forms.get(7)), 23.5);
  assert.equal(nflPointsLine("away_points", forms.get(15), forms.get(7)), 22.5);
  assert.equal(nflPointsLine("total_points", forms.get(15), undefined), null);
  assert.equal(nflPointsLine("home_win", forms.get(15), forms.get(7)), null);
});

test("ht_margin: home minus away after two quarters (owner, 16 Dec 2026); level is 0, so the market is refunded", async () => {
  const { nflMetricValue, nflFormsFromResults } = await import("./nflGames.js");
  const game = (h1: number, h2: number, a1: number, a2: number) => ({
    game: { status: { short: "FT" } },
    scores: { home: { quarter_1: h1, quarter_2: h2, total: 30 }, away: { quarter_1: a1, quarter_2: a2, total: 20 } },
  });
  assert.equal(nflMetricValue(game(7, 7, 3, 0), "ht_margin"), 11);
  assert.equal(nflMetricValue(game(0, 3, 7, 3), "ht_margin"), -7);
  assert.equal(nflMetricValue(game(7, 0, 0, 7), "ht_margin"), 0);
  const forms = nflFormsFromResults([
    { homeTeam: "A", awayTeam: "B", homeScore: 24, awayScore: 17 },
    { homeTeam: "B", awayTeam: "A", homeScore: 20, awayScore: 10 },
    { homeTeam: "A", awayTeam: "C", homeScore: 30, awayScore: 27 },
  ]);
  assert.deepEqual(forms.get("A"), { scoredPerGame: (24 + 10 + 30) / 3, allowedPerGame: (17 + 20 + 27) / 3 });
  assert.equal(forms.has("B"), false);
});
