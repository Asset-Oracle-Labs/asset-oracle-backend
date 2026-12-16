import { strict as assert } from "node:assert";
import test from "node:test";
import { numericIdFrom, selectExtraFixtures } from "./extraSports.js";
import { mmaMetricValue, parseMmaFight } from "./mmaFights.js";
import { parseRugbyGame, rugbyMetricValue } from "./rugbyGames.js";
import { cricketLine, cricketMetricValue, featuredCricketSeries, parseCricketMatch } from "./cricketMatches.js";
import { f1Fixtures, f1MetricValue, parseF1ConstructorStandings, parseF1DriverStandings, parseF1Schedule } from "./formulaOne.js";

const NOW = Date.parse("2026-12-17T08:00:00Z");

test("UFC: only UFC cards, not started; the winner side, and a draw or no contest is 0 (refunded)", () => {
  const raw = {
    id: 1234, timestamp: Date.parse("2026-12-20T03:00:00Z") / 1000, slug: "UFC 310: A vs B", is_main: true,
    status: { short: "NS" }, fighters: { first: { id: 1, name: "Fighter A", logo: "https://media.api-sports.io/mma/fighters/1.png" }, second: { id: 2, name: "Fighter B" } },
  };
  const fight = parseMmaFight(raw);
  assert.ok(fight);
  assert.equal(fight.home.name, "Fighter A");
  assert.equal(fight.competitionName, "UFC 310: A vs B");
  assert.equal(parseMmaFight({ ...raw, slug: "Bellator 300" }), null);
  const finished = (first: boolean, second: boolean) => ({ response: [{ ...raw, status: { short: "FT" }, fighters: { first: { name: "A", winner: first }, second: { name: "B", winner: second } } }] });
  assert.equal(mmaMetricValue(finished(true, false), "winner_side"), 1);
  assert.equal(mmaMetricValue(finished(false, true), "winner_side"), -1);
  assert.equal(mmaMetricValue(finished(false, false), "winner_side"), 0);
  assert.equal(mmaMetricValue({ response: [raw] }, "winner_side"), null);
});

test("Rugby: big competitions only; full-time and half-time margins", () => {
  const raw = {
    id: 77, timestamp: Date.parse("2027-02-06T14:15:00Z") / 1000, status: { short: "NS" },
    league: { name: "Six Nations" }, teams: { home: { name: "Ireland" }, away: { name: "France" } },
  };
  assert.equal(parseRugbyGame(raw)?.priority, 9);
  assert.equal(parseRugbyGame({ ...raw, league: { name: "Six Nations Women" } }), null);
  assert.equal(parseRugbyGame({ ...raw, league: { name: "Regional League" } }), null);
  const done = { ...raw, status: { short: "FT" }, scores: { home: 24, away: 24 }, periods: { first: { home: 10, away: 3 } } };
  assert.equal(rugbyMetricValue({ response: [done] }, "winner_margin"), 0);
  assert.equal(rugbyMetricValue(done, "ht_margin"), 7);
});

test("Cricket: featured T20 series, upcoming matches, lines and results", () => {
  const series = featuredCricketSeries({ data: [
    { id: "11111111-1111-4111-8111-111111111111", name: "Big Bash League 2026-27", t20: 44 },
    { id: "22222222-2222-4222-8222-222222222222", name: "Women's Big Bash League 2026", t20: 40 },
    { id: "33333333-3333-4333-8333-333333333333", name: "Ranji Trophy 2026-27", t20: 0 },
  ] });
  assert.deepEqual(series.map((entry) => entry.name), ["Big Bash League 2026-27"]);
  const match = parseCricketMatch({
    id: "44444444-4444-4444-8444-444444444444", matchType: "t20", dateTimeGMT: "2026-12-18T08:15:00",
    teams: ["Sydney Sixers", "Perth Scorchers"], matchStarted: false, matchEnded: false,
  }, series[0]!);
  assert.ok(match);
  assert.equal(match.kickoff, "2026-12-18T08:15:00.000Z");
  assert.equal(match.query.externalId, "44444444-4444-4444-8444-444444444444");
  assert.equal(cricketLine("home_runs", match), 165.5);
  assert.equal(cricketLine("total_wickets", match), 12.5);
  const result = { data: {
    teams: ["Sydney Sixers", "Perth Scorchers"], matchEnded: true, matchWinner: "Perth Scorchers", status: "Perth Scorchers won by 4 wkts",
    score: [{ inning: "Sydney Sixers Inning 1", r: 171, w: 6, o: 20 }, { inning: "Perth Scorchers Inning 1", r: 172, w: 6, o: 19.4 }],
  } };
  assert.equal(cricketMetricValue(result, "winner_side"), -1);
  assert.equal(cricketMetricValue(result, "home_runs"), 171);
  assert.equal(cricketMetricValue(result, "total_wickets"), 12);
  assert.equal(cricketMetricValue({ data: { ...result.data, matchWinner: "", status: "No result" } }, "winner_side"), 0);
  assert.equal(cricketMetricValue({ data: { ...result.data, matchEnded: false } }, "winner_side"), null);
});

test("Formula 1: race fixtures from the standings, and results", () => {
  const races = parseF1Schedule({ MRData: { RaceTable: { Races: [{ season: "2027", round: "1", raceName: "Australian Grand Prix", date: "2027-03-14", time: "04:00:00Z" }] } } });
  assert.equal(races[0]?.start, Date.parse("2027-03-14T04:00:00Z"));
  const drivers = parseF1DriverStandings({ MRData: { StandingsTable: { StandingsLists: [{ DriverStandings: ["max_verstappen", "norris", "leclerc", "piastri", "russell", "hamilton"].map((id) => ({
    Driver: { driverId: id, givenName: id, familyName: "X" }, Constructors: [{ constructorId: "team" }],
  })) }] } } });
  const constructors = parseF1ConstructorStandings({ MRData: { StandingsTable: { StandingsLists: [{ ConstructorStandings: [
    { Constructor: { constructorId: "mclaren", name: "McLaren" } }, { Constructor: { constructorId: "ferrari", name: "Ferrari" } },
  ] }] } } });
  const wins = f1Fixtures("driver_win", races[0]!, drivers, constructors);
  assert.deepEqual(wins.map((fixture) => fixture.query.driverId), ["max_verstappen", "norris", "leclerc"]);
  assert.deepEqual(f1Fixtures("driver_podium", races[0]!, drivers, constructors).map((fixture) => fixture.query.driverId), ["piastri", "russell", "hamilton"]);
  assert.equal(f1Fixtures("constructor_ahead", races[0]!, drivers, constructors)[0]?.away.name, "Ferrari");
  const results = { MRData: { RaceTable: { Races: [{ Results: Array.from({ length: 20 }, (_, index) => ({
    position: String(index + 1),
    Driver: { driverId: ["norris", "leclerc", "max_verstappen"][index] ?? `d${index}` },
    Constructor: { constructorId: index === 0 ? "mclaren" : index === 1 ? "ferrari" : "other" },
  })) }] } } };
  assert.equal(f1MetricValue(results, "driver_win", { driverId: "norris" }), 1);
  assert.equal(f1MetricValue(results, "driver_podium", { driverId: "max_verstappen" }), 1);
  assert.equal(f1MetricValue(results, "driver_win", { driverId: "absent" }), 0);
  assert.equal(f1MetricValue(results, "constructor_ahead", { constructorId: "mclaren", versusConstructorId: "ferrari" }), 1);
  assert.equal(f1MetricValue({ MRData: { RaceTable: { Races: [] } } }, "driver_win", { driverId: "norris" }), null);
});

test("selection: window, priority, a quota per day; IDs from text are stable", () => {
  const fixture = (id: number, hours: number, priority: number) => ({
    id, kickoff: new Date(NOW + hours * 3_600_000).toISOString(), competitionName: "C",
    home: { name: "A", fullName: "A", crest: null }, away: { name: "B", fullName: "B", crest: null }, priority, query: {},
  });
  const picks = selectExtraFixtures([fixture(1, 2, 9), fixture(2, 10, 1), fixture(3, 11, 5), fixture(4, 200, 9)], {
    now: NOW, minLeadMinutes: 360, lookaheadHours: 48, perDay: 1, existingPerDay: new Map(), excludeIds: new Set(),
  });
  assert.deepEqual(picks.map((pick) => pick.id), [3]);
  assert.equal(numericIdFrom("abc"), numericIdFrom("abc"));
  assert.ok(numericIdFrom("abc") > 0 && numericIdFrom("abc") < 2 ** 53);
});
