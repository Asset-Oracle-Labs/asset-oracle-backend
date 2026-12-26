import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CARD_QUESTIONS, apiSportsNflFacts, apiSportsRugbyFacts, buildCard, cricketFacts, f1Facts, footballDataFacts,
  highlightlySoccerFacts, highlightlyTeamFacts, settleCard, tennisFacts, ufcFacts, type CardEvent, type F1Entry,
} from "./matchCardMarkets.js";

const drivers: F1Entry[] = Array.from({ length: 12 }, (_, i) => ({ driverId: `d${i + 1}`, name: `Driver ${i + 1}`, constructorId: `c${Math.floor(i / 2) + 1}`, constructorName: `Team ${Math.floor(i / 2) + 1}` }));
const pair = (i: number): [F1Entry, F1Entry] => [drivers[2 * i]!, drivers[2 * i + 1]!];

const events: CardEvent[] = [
  { sport: "football", home: "Arsenal", away: "Chelsea", knockout: true, source: "football-data.org" },
  { sport: "highlightly-soccer", home: "Roma", away: "Ajax", source: "Highlightly" },
  { sport: "nba", home: "Lakers", away: "Celtics", source: "Highlightly" },
  { sport: "ncaab", home: "Duke", away: "Kansas", source: "Highlightly" },
  { sport: "nfl", home: "Chiefs", away: "Bills", source: "API-Sports" },
  { sport: "nhl", home: "Rangers", away: "Bruins", source: "Highlightly" },
  { sport: "tennis", home: "Sinner", away: "Alcaraz", bestOf: 5, source: "Live Tennis API" },
  { sport: "rugby", home: "Leinster", away: "Toulouse", source: "API-Sports" },
  { sport: "cricket", home: "India", away: "Australia", runsLine: 170.5, source: "CricketData.org" },
  { sport: "ufc", eventName: "UFC Fight Night", fights: [{ first: "A", second: "B" }, { first: "C", second: "D" }], source: "API-Sports" },
  { sport: "f1", eventName: "Grand Prix", drivers, teammatePairs: [pair(0), pair(1)], constructorPairs: [[drivers[0]!, drivers[2]!]], source: "Jolpica" },
];

const find = (event: CardEvent, rowKey: string, label: string) => {
  const card = buildCard(event);
  const row = card.rows.find((r) => r.key === rowKey);
  assert.ok(row, `row ${rowKey}`);
  const answer = row.answers.find((a) => a.label === label);
  assert.ok(answer, `answer ${label} in ${rowKey}`);
  return answer;
};
/** What a pick on this answer would be judged as: true when it won, false when it lost, null void or unknown. */
const pick = (event: CardEvent, facts: unknown, rowKey: string, label: string) => {
  const answer = find(event, rowKey, label);
  const outcome = settleCard(event, facts)[answer.questionIndex];
  if (outcome === "INVALID" || outcome === null) return outcome;
  return (outcome === "YES") === answer.yes;
};

test("every sport's card fits the contract and every question has text and rules", () => {
  for (const event of events) {
    const card = buildCard(event);
    assert.ok(card.questions.length > 0 && card.questions.length <= MAX_CARD_QUESTIONS, `${event.sport}: ${card.questions.length}`);
    assert.equal(settleCard(event, null).length, card.questions.length);
    assert.ok(settleCard(event, null).every((o) => o === null));
    for (const q of card.questions) {
      assert.ok(q.text.length >= 12 && q.rules.length >= 20, q.key);
      assert.ok(q.group >= 0 && q.group <= 255);
    }
    assert.equal(new Set(card.questions.map((q) => q.key)).size, card.questions.length, `${event.sport}: unique keys`);
    for (const row of card.rows) for (const a of row.answers) assert.ok(a.questionIndex < card.questions.length);
  }
  assert.equal(buildCard(events[0]!).tabs.join(","), "Main,Goals,Halves,Handicap,Specials");
});

test("a two-answer row is one question; a three-way row is one question per answer in one group", () => {
  const card = buildCard(events[0]!);
  const gg = card.rows.find((r) => r.key === "gg")!;
  assert.equal(gg.answers[0]!.questionIndex, gg.answers[1]!.questionIndex);
  assert.deepEqual(gg.answers.map((a) => a.yes), [true, false]);
  const win = card.rows.find((r) => r.key === "win")!;
  const groups = win.answers.map((a) => card.questions[a.questionIndex]!.group);
  assert.equal(new Set(groups).size, 1);
  assert.ok(groups[0]! > 0);
  const dc = card.rows.find((r) => r.key === "double_chance")!;
  assert.ok(dc.answers.every((a) => card.questions[a.questionIndex]!.group === 0), "double chance answers overlap, so no group");
});

test("football settles every market from one finished match: 2-1 with 0-1 at half-time", () => {
  const raw = { match: { status: "FINISHED", score: { duration: "REGULAR", fullTime: { home: 2, away: 1 }, halfTime: { home: 0, away: 1 } } } };
  const facts = footballDataFacts(raw);
  const e = events[0]!;
  assert.equal(pick(e, facts, "win", "Arsenal"), true);
  assert.equal(pick(e, facts, "win", "Draw"), false);
  assert.equal(pick(e, facts, "gg", "GG"), true);
  assert.equal(pick(e, facts, "ou:2.5", "Over"), true);
  assert.equal(pick(e, facts, "ou:3.5", "Under"), true);
  assert.equal(pick(e, facts, "correct_score", "2-1"), true);
  assert.equal(pick(e, facts, "correct_score", "Other"), false);
  assert.equal(pick(e, facts, "ht", "Chelsea"), true);
  assert.equal(pick(e, facts, "sh", "Arsenal"), true);
  assert.equal(pick(e, facts, "htft", "Chelsea / Arsenal"), true);
  assert.equal(pick(e, facts, "high_half", "2nd"), true);
  assert.equal(pick(e, facts, "both_halves", "Yes"), true);
  assert.equal(pick(e, facts, "home_both_halves", "No"), true);
  assert.equal(pick(e, facts, "handicap:-1", "Draw"), true);
  assert.equal(pick(e, facts, "dnb", "Arsenal"), true);
  assert.equal(pick(e, facts, "double_chance", "Either team wins"), true);
  assert.equal(pick(e, facts, "win_to_nil", "No"), true);
  assert.equal(pick(e, facts, "margin", "Arsenal by 1"), true);
  assert.equal(pick(e, facts, "odd_even", "Odd"), true);
  assert.equal(pick(e, facts, "extra_time", "No"), true);
});

test("Draw no bet is void on a draw; extra time and penalties come from the duration", () => {
  const raw = { status: "FINISHED", score: { duration: "PENALTY_SHOOTOUT", regularTime: { home: 1, away: 1 }, fullTime: { home: 1, away: 1 }, halfTime: { home: 1, away: 0 } } };
  const facts = footballDataFacts(raw);
  assert.equal(pick(events[0]!, facts, "dnb", "Arsenal"), "INVALID");
  assert.equal(pick(events[0]!, facts, "extra_time", "Yes"), true);
  assert.equal(pick(events[0]!, facts, "penalties", "Yes"), true);
  assert.equal(footballDataFacts({ status: "IN_PLAY" }), null);
});

test("Highlightly soccer builds full time from the two halves", () => {
  const facts = highlightlySoccerFacts({ data: [{ state: { description: "Finished", score: { current: "3 - 1", firstPeriod: "1 - 0", secondPeriod: "1 - 1" } } }] });
  assert.deepEqual(facts?.ft, [2, 1]);
  assert.equal(pick(events[1]!, facts, "ht", "Roma"), true);
  assert.equal(buildCard(events[1]!).rows.some((r) => r.key === "extra_time"), false);
});

test("NBA settles quarters, halves and overtime from Highlightly's period list", () => {
  const facts = highlightlyTeamFacts({ state: { description: "Finished", score: { homeTeam: [30, 25, 28, 27, 10], awayTeam: [28, 27, 25, 30, 8] } } }, 4);
  const e = events[2]!;
  assert.deepEqual(facts?.final, [120, 118]);
  assert.equal(pick(e, facts, "win", "Lakers"), true);
  assert.equal(pick(e, facts, "overtime", "Yes"), true);
  assert.equal(pick(e, facts, "q1_win", "Lakers"), true);
  assert.equal(pick(e, facts, "q2_win", "Celtics"), true);
  assert.equal(pick(e, facts, "h1_win", "Lakers"), "INVALID"); // 55-55 at half-time
  assert.equal(pick(e, facts, "total:230.5", "Over"), true);
  assert.equal(pick(e, facts, "margin", "1-5"), true);
  assert.equal(pick(e, facts, "high_quarter", "Q1"), true); // Q1 58 beats Q4 57
});

test("NFL reads quarters and overtime from API-Sports", () => {
  const facts = apiSportsNflFacts({ response: [{ game: { status: { short: "AOT" } }, scores: {
    home: { quarter_1: 7, quarter_2: 3, quarter_3: 7, quarter_4: 7, overtime: 3, total: 27 },
    away: { quarter_1: 0, quarter_2: 10, quarter_3: 7, quarter_4: 7, overtime: 0, total: 24 },
  } }] });
  const e = events[4]!;
  assert.equal(pick(e, facts, "overtime", "Yes"), true);
  assert.equal(pick(e, facts, "ht", "Tie"), true);
  assert.equal(pick(e, facts, "htft", "Tie / Chiefs"), true);
  assert.equal(pick(e, facts, "q1_win", "Chiefs"), true);
});

test("NHL period results and rugby halves", () => {
  const nhl = highlightlyTeamFacts({ state: { description: "Finished", score: { current: "3 - 2", firstPeriod: "1 - 0", secondPeriod: "1 - 1", thirdPeriod: "0 - 1", overtime: "1 - 0" } } }, 3);
  assert.equal(pick(events[5]!, nhl, "overtime", "Yes"), true);
  assert.equal(pick(events[5]!, nhl, "p3_win", "Bruins"), true);
  const rugby = apiSportsRugbyFacts({ response: [{ status: { short: "FT" }, scores: { home: 30, away: 20 }, periods: { first: { home: 10, away: 13 }, second: { home: 20, away: 7 } } }] });
  assert.equal(pick(events[7]!, rugby, "htft", "Toulouse / Leinster"), true);
  assert.equal(pick(events[7]!, rugby, "margin", "8-14"), true);
});

test("tennis: set betting, tie-break and a retirement", () => {
  const e = events[6]!;
  const done = tennisFacts({ winner: 1, format: "BO5", score: { games: [[6, 4, 7, 6], [3, 6, 6, 3]] } });
  assert.equal(pick(e, done, "set_betting", "3-1"), true);
  assert.equal(pick(e, done, "tie_break", "Yes"), true);
  assert.equal(pick(e, done, "total_sets", "4"), true);
  assert.equal(pick(e, done, "first_set", "Sinner"), true);
  const retired = tennisFacts({ winner: 2, format: "BO5", end: "RETIRED", score: { games: [[6], [3]] } });
  assert.equal(pick(e, retired, "winner", "Alcaraz"), true);
  assert.equal(pick(e, retired, "set_betting", "3-0"), null); // left to the validators
});

test("cricket, UFC and Formula 1", () => {
  const cricket = cricketFacts({ data: { matchEnded: true, teams: ["India", "Australia"], matchWinner: "India", tossWinner: "Australia",
    score: [{ inning: "India Inning 1", r: 182, w: 6 }, { inning: "Australia Inning 1", r: 170, w: 9 }] } });
  assert.equal(pick(events[8]!, cricket, "winner", "India"), true);
  assert.equal(pick(events[8]!, cricket, "home_runs:180.5", "Over"), true);
  assert.equal(pick(events[8]!, cricket, "wickets:13.5", "Over"), true);
  assert.equal(pick(events[8]!, cricket, "toss", "Australia"), true);

  const ufc = ufcFacts({ response: [{ id: 7, status: { short: "FT" }, fighters: { first: { winner: false }, second: { winner: true } } }] }, [7, 8]);
  assert.equal(pick(events[9]!, ufc, "fight1", "B"), true);
  assert.equal(pick(events[9]!, ufc, "fight2", "C"), null);

  const results = drivers.map((d, i) => ({ positionText: i < 11 ? String(i + 1) : "R", grid: String(i === 3 ? 1 : i + 5), Driver: { driverId: d.driverId }, Constructor: { constructorId: d.constructorId }, FastestLap: { rank: String(i === 11 ? 1 : i + 2) } }));
  const f1 = f1Facts({ MRData: { RaceTable: { Races: [{ Results: results }] } } });
  assert.equal(pick(events[10]!, f1, "winner", "Driver 1"), true);
  assert.equal(pick(events[10]!, f1, "pole", "Driver 4"), true);
  assert.equal(pick(events[10]!, f1, "fastest_lap", "Field"), true);
  assert.equal(pick(events[10]!, f1, "h2h1", "Driver 1"), true);
  assert.equal(pick(events[10]!, f1, "finishers:15.5", "Under"), true);
});
