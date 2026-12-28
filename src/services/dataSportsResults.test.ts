import test from "node:test";
import assert from "node:assert/strict";
import { keccak256, toBytes } from "viem";
import { footballResult, nbaResult, parseResultDate, resultDates, sportResultFingerprint, sportResultPayload } from "./dataSportsResults.js";
import { DATA_FEEDS, findDataFeed } from "./dataFeedCatalog.js";
import { refreshMinutesFor } from "./dataFeeds.js";

const SOURCE = { sourceUrl: "https://api.example/matches", retrievedAt: "2026-11-22T22:10:00Z" };

function footballMatch(overrides: Record<string, unknown> = {}) {
  return {
    id: 501, utcDate: "2026-11-22T19:45:00Z", status: "FINISHED",
    competition: { code: "SA", name: "Serie A" },
    homeTeam: { name: "SS Lazio", shortName: "Lazio" }, awayTeam: { name: "US Lecce", shortName: "Lecce" },
    score: { duration: "REGULAR", fullTime: { home: 2, away: 1 } },
    ...overrides,
  };
}

test("a finished football match gives its regular-time score", () => {
  const result = footballResult(footballMatch(), SOURCE);
  assert.ok(result);
  assert.equal(result.homeTeam, "SS Lazio");
  assert.equal(result.homeScore, 2);
  assert.equal(result.awayScore, 1);
  assert.equal(result.decidedIn, "REGULAR");
  assert.equal(result.finalHomeScore, null);
  assert.equal(result.competition, "Serie A");
  assert.match(result.contentHash, /^[0-9a-f]{64}$/);
});

test("extra time keeps the regular-time score and adds the final one; unfinished matches are skipped", () => {
  const cup = footballResult(footballMatch({
    score: { duration: "EXTRA_TIME", regularTime: { home: 1, away: 1 }, fullTime: { home: 2, away: 1 } },
  }), SOURCE);
  assert.ok(cup);
  assert.deepEqual([cup.homeScore, cup.awayScore, cup.finalHomeScore, cup.finalAwayScore, cup.decidedIn], [1, 1, 2, 1, "EXTRA_TIME"]);
  assert.equal(footballResult(footballMatch({ status: "IN_PLAY" }), SOURCE), null);
  assert.equal(footballResult(footballMatch({ score: { duration: "EXTRA_TIME", fullTime: { home: 2, away: 1 } } }), SOURCE), null,
    "no regular-time score is ever guessed");
});

test("a finished NBA game gives its final score, overtime included", () => {
  const game = {
    id: 9001, date: { start: "2026-11-23T00:30:00Z" }, status: { long: "Finished" },
    teams: { home: { id: 1, name: "Boston Celtics", nickname: "Celtics" }, visitors: { id: 2, name: "Los Angeles Lakers", nickname: "Lakers" } },
    scores: { home: { points: 118 }, visitors: { points: 121 } },
  };
  const result = nbaResult(game, SOURCE);
  assert.ok(result);
  assert.deepEqual([result.homeTeam, result.awayTeam, result.homeScore, result.awayScore, result.decidedIn], ["Boston Celtics", "Los Angeles Lakers", 118, 121, "FINAL"]);
  assert.equal(nbaResult({ ...game, status: { long: "In Play" } }, SOURCE), null);
});

test("a result's fingerprint is the keccak-256 of its payload", () => {
  const result = footballResult(footballMatch(), SOURCE);
  assert.ok(result);
  const payload = sportResultPayload(result);
  assert.equal(JSON.parse(payload).type, "sport-result");
  assert.equal(sportResultFingerprint(result), keccak256(toBytes(payload)));
  assert.notEqual(sportResultFingerprint(result), sportResultFingerprint({ ...result, homeScore: 3 }));
});

test("dates: yesterday and today in UTC, and checked query dates", () => {
  assert.deepEqual(resultDates(Date.parse("2026-11-22T00:30:00Z")), ["2026-11-21", "2026-11-22"]);
  assert.equal(parseResultDate(undefined, Date.parse("2026-11-22T10:00:00Z")), "2026-11-22");
  assert.equal(parseResultDate("2026-11-20", 0), "2026-11-20");
  assert.equal(parseResultDate("20-11-2026", 0), null);
});

test("US economic releases are monthly FRED feeds with the same IDs and measures as before, checked hourly", () => {
  const monthly = DATA_FEEDS.filter((feed) => feed.monthly);
  assert.deepEqual(monthly.map((feed) => feed.id), [
    "us-cpi-yoy", "us-core-cpi-yoy", "us-unemployment-rate", "us-nonfarm-payrolls-change", "us-ppi-mom",
    "us-job-openings", "us-retail-sales-mom", "us-industrial-production-mom",
  ]);
  assert.ok(monthly.every((feed) => feed.sourceId === "fred" && feed.reader === "fred" && feed.query.seriesId));
  // The same series and transformations the US release markets settle on.
  assert.deepEqual(findDataFeed("us-cpi-yoy")?.query, { seriesId: "CPIAUCNS", units: "pc1" });
  assert.deepEqual(findDataFeed("us-core-cpi-yoy")?.query, { seriesId: "CPILFENS", units: "pc1" });
  assert.deepEqual(findDataFeed("us-ppi-mom")?.query, { seriesId: "PPIFIS", units: "pch" });
  assert.deepEqual(findDataFeed("us-nonfarm-payrolls-change")?.query, { seriesId: "PAYEMS", units: "chg" });
  assert.deepEqual(findDataFeed("us-unemployment-rate")?.query, { seriesId: "UNRATE" });
  assert.ok(!DATA_FEEDS.some((feed) => feed.sourceId === "bls"), "no feed reads BLS any more");
  assert.equal(refreshMinutesFor("fred", {}), 60);
  assert.equal(refreshMinutesFor("api-nba", {}), 180);
});
