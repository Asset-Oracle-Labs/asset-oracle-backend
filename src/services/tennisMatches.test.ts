import assert from "node:assert/strict";
import test from "node:test";
import { parseTennisMatch, selectFeaturedTennisMatches, tennisGamesLine, tennisMetricValue, type TennisMatch } from "./tennisMatches.js";

const START = "2027-01-20T09:00:00Z";

/** One match as the Live Tennis API returns it (GET /matches/{id} returns it bare). */
function rawMatch(overrides: Record<string, unknown> = {}) {
  return {
    id: 50001,
    tournament: "Australian Open",
    tour: "atp",
    format: "BO5",
    round: "QF",
    status: "upcoming",
    event_status: null,
    is_doubles: false,
    scheduled_time: START,
    players: {
      p1: { id: 1, name: "Jannik Sinner", ranking: 1, is_doubles_team: false, tour: "atp" },
      p2: { id: 2, name: "Carlos Alcaraz", ranking: 2, is_doubles_team: false, tour: "atp" },
    },
    score: null,
    ...overrides,
  };
}

function completed(overrides: Record<string, unknown> = {}) {
  return rawMatch({
    status: "completed",
    winner: 1,
    score: { sets: [3, 2], games: [[6, 4, 7, 3, 6], [4, 6, 6, 6, 2]], points: ["0", "0"] },
    ...overrides,
  });
}

test("parses a singles match: player 1 as home, player 2 as away, rankings and format", () => {
  const match = parseTennisMatch(rawMatch())!;
  assert.equal(match.id, 50001);
  assert.equal(match.kickoff, "2027-01-20T09:00:00.000Z");
  assert.equal(match.home.name, "Jannik Sinner");
  assert.equal(match.away.name, "Carlos Alcaraz");
  assert.equal(match.homeRanking, 1);
  assert.equal(match.format, "BO5");
  assert.equal(match.competitionName, "Australian Open");
  assert.equal(parseTennisMatch({ data: [rawMatch()] })?.id, 50001);
});

test("doubles and malformed matches are not parsed", () => {
  assert.equal(parseTennisMatch(rawMatch({ is_doubles: true })), null);
  assert.equal(parseTennisMatch(rawMatch({ scheduled_time: null })), null);
  assert.equal(parseTennisMatch({ id: 3 }), null);
});

test("a match played to the end: winner, total games, deciding set", () => {
  const raw = completed();
  assert.equal(tennisMetricValue(raw, "home_win"), 1);
  assert.equal(tennisMetricValue(raw, "away_win"), 0);
  assert.equal(tennisMetricValue(raw, "total_games"), 26 + 24);
  assert.equal(tennisMetricValue(raw, "deciding_set"), 1);
  const straight = completed({ format: "BO3", winner: 2, score: { sets: [0, 2], games: [[3, 4], [6, 6]] } });
  assert.equal(tennisMetricValue(straight, "home_win"), 0);
  assert.equal(tennisMetricValue(straight, "deciding_set"), 0);
  assert.equal(tennisMetricValue(straight, "total_games"), 19);
});

test("no result before the end, for a cancelled match, or when the winner is unknown", () => {
  assert.equal(tennisMetricValue(rawMatch(), "home_win"), null);
  assert.equal(tennisMetricValue(rawMatch({ status: "live" }), "home_win"), null);
  assert.equal(tennisMetricValue(rawMatch({ status: "cancelled" }), "home_win"), null);
  assert.equal(tennisMetricValue(completed({ winner: null }), "home_win"), null);
  assert.equal(tennisMetricValue(completed({ winner: null }), "total_games"), null);
});

test("retirement: the winner stands, games and sets markets get no result", () => {
  const retired = completed({ event_status: "Retired", withdrew: 2, winner: 1, score: { sets: [1, 0], games: [[6, 3], [4, 1]] } });
  assert.equal(tennisMetricValue(retired, "home_win"), 1);
  assert.equal(tennisMetricValue(retired, "total_games"), null);
  assert.equal(tennisMetricValue(retired, "deciding_set"), null);
});

test("walkover: nothing settles", () => {
  const walkover = completed({ event_status: "Walk Over", withdrew: 2, winner: 1, score: null });
  assert.equal(tennisMetricValue(walkover, "home_win"), null);
  assert.equal(tennisMetricValue(walkover, "total_games"), null);
});

function match(id: number, hoursAhead: number, r1: number | null, r2: number | null, tournament = "Australian Open"): TennisMatch {
  const kickoff = new Date(Date.parse(START) + (hoursAhead - 24) * 3_600_000).toISOString();
  return parseTennisMatch(rawMatch({
    id, scheduled_time: kickoff, tournament,
    players: { p1: { name: `Player ${id}a`, ranking: r1 }, p2: { name: `Player ${id}b`, ranking: r2 } },
  }))!;
}

test("selection: well-ranked main-tour singles only, best-ranked first, per-day cap", () => {
  const now = Date.parse(START) - 24 * 3_600_000;
  const matches = [
    match(1, 24, 40, 90),
    match(2, 25, 1, 8),
    match(3, 26, 120, 30),               // one player outside the top 100
    match(4, 26, 60, 70),                // neither in the top 50
    match(5, 2, 3, 4),                   // too soon
    match(6, 24, 5, 6, "M25 Ollersbach"),  // ITF
    match(7, 24, 5, 6, "Canberra Challenger"),
    match(8, 26, 10, null),              // unranked player
  ];
  const picks = selectFeaturedTennisMatches(matches, {
    now, minLeadMinutes: 360, lookaheadHours: 48, perDay: 2, existingPerDay: new Map(), maxRanking: 100, excludeIds: new Set(),
  });
  assert.deepEqual(picks.map((m) => m.id), [2, 1]);
});

test("games line by format and tour", () => {
  assert.equal(tennisGamesLine({ format: "BO5", tour: "atp" }), 38.5);
  assert.equal(tennisGamesLine({ format: "BO3", tour: "atp" }), 22.5);
  assert.equal(tennisGamesLine({ format: "BO3", tour: "wta" }), 21.5);
  assert.equal(tennisGamesLine({ format: "", tour: "atp" }), null);
});
