import { strict as assert } from "node:assert";
import test from "node:test";
import {
  featuredScore, fillMatchText, footballDataMetricValue, formatKickoff, parseFootballDataMatch,
  regularTimeScore, safeCrestUrl, selectFeaturedMatches, type FootballMatch,
} from "./footballDataMatches.js";

const finished = (score: Record<string, unknown>, status = "FINISHED") => ({
  id: 100, utcDate: "2026-11-21T15:00:00Z", status,
  competition: { code: "PL", name: "Premier League" },
  homeTeam: { name: "Arsenal FC", shortName: "Arsenal", crest: "https://crests.football-data.org/57.png" },
  awayTeam: { name: "Chelsea FC", shortName: "Chelsea", crest: "https://crests.football-data.org/61.png" },
  score,
});

function match(id: number, code: string, home: string, away: string, kickoff: string, status = "TIMED"): FootballMatch {
  return {
    id, kickoff, status, competitionCode: code, competitionName: code,
    home: { name: home, fullName: home, crest: null }, away: { name: away, fullName: away, crest: null },
  };
}

test("parses a match and prefers the short team name", () => {
  const parsed = parseFootballDataMatch(finished({ duration: "REGULAR", fullTime: { home: 2, away: 1 } }));
  assert.equal(parsed?.id, 100);
  assert.equal(parsed?.home.name, "Arsenal");
  assert.equal(parsed?.home.fullName, "Arsenal FC");
  assert.equal(parsed?.home.crest, "https://crests.football-data.org/57.png");
  assert.equal(parsed?.competitionName, "Premier League");
  assert.equal(parseFootballDataMatch({ match: finished({}) })?.id, 100);
});

test("rejects malformed matches", () => {
  assert.equal(parseFootballDataMatch(null), null);
  assert.equal(parseFootballDataMatch({ id: 0 }), null);
  assert.equal(parseFootballDataMatch({ ...finished({}), utcDate: "not a date" }), null);
  assert.equal(parseFootballDataMatch({ ...finished({}), homeTeam: {} }), null);
});

test("crest links must come from the trusted hosts over https", () => {
  assert.equal(safeCrestUrl("https://crests.football-data.org/57.svg"), "https://crests.football-data.org/57.svg");
  assert.equal(safeCrestUrl("https://upload.wikimedia.org/wikipedia/en/5/53/Arsenal_FC.svg"), "https://upload.wikimedia.org/wikipedia/en/5/53/Arsenal_FC.svg");
  assert.equal(safeCrestUrl("http://crests.football-data.org/57.png"), null);
  assert.equal(safeCrestUrl("https://evil.example/57.png"), null);
  assert.equal(safeCrestUrl("https://crests.football-data.org.evil.example/57.png"), null);
  assert.equal(safeCrestUrl("javascript:alert(1)"), null);
  assert.equal(safeCrestUrl(null), null);
});

test("metrics use the regular-time score of a finished match", () => {
  const raw = finished({ duration: "REGULAR", fullTime: { home: 2, away: 1 } });
  assert.equal(footballDataMetricValue(raw, "home_win"), 1);
  assert.equal(footballDataMetricValue(raw, "away_win"), 0);
  assert.equal(footballDataMetricValue(raw, "draw"), 0);
  assert.equal(footballDataMetricValue(raw, "total_goals"), 3);
  assert.equal(footballDataMetricValue(raw, "both_teams_score"), 1);
  const draw = finished({ duration: "REGULAR", fullTime: { home: 0, away: 0 } });
  assert.equal(footballDataMetricValue(draw, "draw"), 1);
  assert.equal(footballDataMetricValue(draw, "both_teams_score"), 0);
  assert.equal(footballDataMetricValue(draw, "total_goals"), 0);
});

test("no result is produced before the match is finished", () => {
  for (const status of ["SCHEDULED", "TIMED", "IN_PLAY", "PAUSED", "POSTPONED", "SUSPENDED", "CANCELLED"]) {
    assert.equal(footballDataMetricValue(finished({ duration: "REGULAR", fullTime: { home: 1, away: 0 } }, status), "home_win"), null, status);
  }
  assert.equal(footballDataMetricValue(finished({}), "home_win"), null);
  assert.equal(footballDataMetricValue(null, "home_win"), null);
});

test("extra time and penalties are never mistaken for the regular-time result", () => {
  const extraTime = finished({ duration: "EXTRA_TIME", fullTime: { home: 3, away: 2 }, regularTime: { home: 2, away: 2 }, extraTime: { home: 1, away: 0 } });
  assert.deepEqual(regularTimeScore(extraTime), { home: 2, away: 2 });
  assert.equal(footballDataMetricValue(extraTime, "draw"), 1);
  const noBreakdown = finished({ duration: "PENALTY_SHOOTOUT", fullTime: { home: 5, away: 4 } });
  assert.equal(regularTimeScore(noBreakdown), null);
  assert.equal(footballDataMetricValue(noBreakdown, "home_win"), null);
});

test("unknown metrics and invalid scores give no value", () => {
  assert.equal(footballDataMetricValue(finished({ duration: "REGULAR", fullTime: { home: 2, away: 1 } }), "corners"), null);
  assert.equal(footballDataMetricValue(finished({ duration: "REGULAR", fullTime: { home: -1, away: 1 } }), "home_win"), null);
  assert.equal(footballDataMetricValue(finished({ duration: "REGULAR", fullTime: { home: 1.5, away: 1 } }), "home_win"), null);
});

test("big-club matches outrank small ones, and the competition breaks ties", () => {
  const big = match(1, "PL", "Arsenal", "Chelsea", "2026-11-22T15:00:00Z");
  const small = match(2, "PL", "Burnley", "Luton", "2026-11-22T15:00:00Z");
  const bigLaLiga = match(3, "PD", "Real Madrid", "Getafe", "2026-11-22T15:00:00Z");
  assert.ok(featuredScore(big) > featuredScore(bigLaLiga));
  assert.ok(featuredScore(bigLaLiga) > featuredScore(small));
});

test("selection respects lead time, window, status, exclusions and limits", () => {
  const now = Date.parse("2026-11-20T08:00:00Z");
  const options = { now, minLeadMinutes: 360, lookaheadHours: 48, limit: 3, perCompetition: 2, excludeIds: new Set<number>([5]) };
  const matches = [
    match(1, "PL", "Arsenal", "Chelsea", "2026-11-20T12:00:00Z"),      // too soon (4h)
    match(2, "PL", "Liverpool", "Manchester City", "2026-11-21T15:00:00Z"),
    match(3, "PL", "Tottenham", "Newcastle", "2026-11-21T17:30:00Z"),
    match(4, "PL", "Aston Villa", "Brighton", "2026-11-22T07:00:00Z"),   // third PL match, over per-competition cap
    match(5, "PD", "Real Madrid", "Barcelona", "2026-11-21T20:00:00Z"),  // excluded
    match(6, "SA", "Juventus", "Napoli", "2026-11-21T19:45:00Z"),
    match(7, "PL", "Arsenal", "Everton", "2026-11-25T15:00:00Z"),       // beyond 48h
    match(8, "SA", "Genoa", "Cagliari", "2026-11-21T14:00:00Z", "FINISHED"),
    match(9, "BL1", "Bayern", "Dortmund", "2026-11-21T17:30:00Z", "POSTPONED"),
  ];
  const picked = selectFeaturedMatches(matches, options).map((item) => item.id);
  assert.deepEqual(picked, [2, 3, 6]);
  assert.deepEqual(selectFeaturedMatches(matches, { ...options, limit: 1 }).map((item) => item.id), [2]);
  assert.deepEqual(selectFeaturedMatches([], options), []);
});

test("kickoff and team names are filled into template wording", () => {
  const item = match(1, "PL", "Arsenal", "Chelsea", "2026-11-22T15:00:00Z");
  item.competitionName = "Premier League";
  assert.equal(formatKickoff(item.kickoff), "Sun 22 Nov 2026, 15:00 UTC");
  assert.equal(
    fillMatchText("Will {{homeTeam}} beat {{awayTeam}}? ({{competition}}, {{kickoff}})", item),
    "Will Arsenal beat Chelsea? (Premier League, Sun 22 Nov 2026, 15:00 UTC)",
  );
});
