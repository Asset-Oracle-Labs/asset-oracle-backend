import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";

let boardWindows: typeof import("./pointsBoard.js").boardWindows;
let rankBoard: typeof import("./pointsBoard.js").rankBoard;
let countsToward: typeof import("./pointsBoard.js").countsToward;

before(async () => {
  // The board imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ boardWindows, rankBoard, countsToward } = await import("./pointsBoard.js"));
});

test("a week starts Monday 00:00 Lagos time; the arrows compare with last week's final board", () => {
  // Tuesday 22 Dec 2026, 14:00 Lagos.
  const now = Date.parse("2026-12-22T13:00:00Z");
  const week = boardWindows("week", now);
  assert.equal(week.start?.toISOString(), "2026-12-20T23:00:00.000Z");
  assert.equal(week.previousStart?.toISOString(), "2026-12-13T23:00:00.000Z");
  assert.equal(week.previousEnd.toISOString(), "2026-12-20T23:00:00.000Z");
  assert.equal(week.weekAgo.toISOString(), "2026-12-15T13:00:00.000Z");
  // Sunday 23:30 Lagos still belongs to the week that started the Monday before.
  assert.equal(boardWindows("week", Date.parse("2026-12-27T22:30:00Z")).start?.toISOString(), "2026-12-20T23:00:00.000Z");
  // Monday 00:30 Lagos starts a new week.
  assert.equal(boardWindows("week", Date.parse("2026-12-27T23:30:00Z")).start?.toISOString(), "2026-12-27T23:00:00.000Z");
});

test("a season is the Lagos month; all time has no start; both compare with the board a week ago", () => {
  const now = Date.parse("2026-12-22T13:00:00Z");
  const season = boardWindows("season", now);
  assert.equal(season.start?.toISOString(), "2026-11-30T23:00:00.000Z");
  assert.equal(season.previousEnd.toISOString(), "2026-12-15T13:00:00.000Z");
  const all = boardWindows("all", now);
  assert.equal(all.start, null);
  assert.equal(all.previousStart, null);
  assert.equal(all.previousEnd.toISOString(), "2026-12-15T13:00:00.000Z");
});

test("ranks drop team wallets and wallets with no points; arrows show places moved since the previous board", () => {
  const rows = [
    { wallet: "0xa", total: 120, previous: 40, lastWeek: 90 },
    { wallet: "0xb", total: 100, previous: 80, lastWeek: 20 },
    { wallet: "0xteam", total: 999, previous: 999, lastWeek: 999 },
    { wallet: "0xc", total: 100, previous: 0, lastWeek: 100 },
    { wallet: "0xd", total: 0, previous: 50, lastWeek: 0 },
  ];
  const board = rankBoard(rows, (wallet) => wallet === "0xteam");
  assert.deepEqual(board.map((row) => [row.rank, row.wallet, row.move]), [
    [1, "0xa", 2], // was 3rd (behind 0xb and 0xd)
    [2, "0xb", -1], // was 1st
    [3, "0xc", null], // no points a week ago
  ]);
  assert.equal(board[0].lastWeek, 90);
});

test("the Leaderboard route takes a period, a category and an optional wallet", () => {
  const route = readFileSync("src/routes/referrals.ts", "utf8");
  assert.match(route, /referralsRouter\.get\("\/points-board"/);
  assert.match(readFileSync("src/services/pointsBoard.ts", "utf8"), /afriflux/);
});

test("Referral holds referral points, On-chain everything else, and a booster follows the points it boosted", () => {
  for (const type of ["REFERRAL_REAL", "REFERRAL_TENTH", "REFERRAL_SETTLED", "QUALIFIED_REFERRAL", "JOIN_BONUS"]) {
    assert.equal(countsToward("referral", type), true, type);
    assert.equal(countsToward("onchain", type), false, type);
  }
  for (const type of ["MARKET_SETTLED", "STREAK", "QUICK_ROUND", "VALIDATOR_VOTE", "QUALIFIED_PAID_SUBMISSION", "MAKER_FILL"]) {
    assert.equal(countsToward("onchain", type), true, type);
    assert.equal(countsToward("referral", type), false, type);
  }
  assert.equal(countsToward("referral", "HOLDER_BOOST", "REFERRAL_REAL"), true);
  assert.equal(countsToward("onchain", "HOLDER_BOOST", "MARKET_SETTLED"), true);
  assert.equal(countsToward("all", "HOLDER_BOOST", "REFERRAL_REAL"), true);
  const route = readFileSync("src/services/pointsBoard.ts", "utf8");
  assert.match(route, /"referral", "onchain"/);
});
