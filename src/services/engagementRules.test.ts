import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  badgesFor, cleanComment, lagosWeek, morningPostText, oddsMoved, practiceBalance, practiceOdds, practicePayout,
  recapPostText, winStreaks, winnersPostText, yesPercent,
} from "./engagementRules.js";

test("Lagos week runs Monday 00:00 to Monday 00:00 Lagos time", () => {
  // Sunday 23:30 Lagos = Sunday 22:30 UTC: still last week. Monday 00:30 Lagos = Sunday 23:30 UTC: new week.
  assert.equal(lagosWeek(Date.UTC(2026, 11, 6, 22, 30)).key, "2026-11-30");
  assert.equal(lagosWeek(Date.UTC(2026, 11, 6, 23, 30)).key, "2026-12-07");
  const week = lagosWeek(Date.UTC(2026, 11, 9, 12));
  assert.equal(week.endMs - week.startMs, 7 * 86_400_000);
  assert.equal(new Date(week.startMs).toISOString(), "2026-12-06T23:00:00.000Z");
});

test("odds, practice payouts and balance", () => {
  assert.equal(yesPercent(0n, 0n), 50);
  assert.equal(yesPercent(3n, 1n), 75);
  assert.equal(practiceOdds(99), 95);
  assert.equal(practiceOdds(1), 5);
  assert.equal(practicePayout(100, 25, true, 1), 400);
  assert.equal(practicePayout(100, 25, true, 2), 0);
  assert.equal(practicePayout(100, 25, true, 3), 100);
  assert.equal(practicePayout(100, 25, true, null), null);
  assert.equal(practiceBalance([{ amount: 100, payout: 400 }, { amount: 50, payout: null }, { amount: 30, payout: 0 }], 0), 1_000 - 100 + 400 - 50 - 30);
});

test("streaks, badges and odds alerts", () => {
  assert.deepEqual(winStreaks([true, true, false, true, true, true]), { current: 3, best: 3 });
  const ids = badgesFor({ predictions: 12, settled: 10, wins: 7, bestStreak: 3, underdogWins: 1, bestCategoryWins: 5, practicePicks: 10 }).map((badge) => badge.id);
  assert.deepEqual(ids, ["first", "regular", "hot", "underdog", "sharp", "ace", "graduate"]);
  assert.equal(oddsMoved(null, 60), false);
  assert.equal(oddsMoved(50, 59), false);
  assert.equal(oddsMoved(50, 61), true);
});

test("comments: trimmed, no links, length limit", () => {
  assert.deepEqual(cleanComment("  Arsenal   will win  "), { text: "Arsenal will win" });
  assert.ok("error" in cleanComment("check https://scam.xyz"));
  assert.ok("error" in cleanComment("join t.me/freemoney"));
  assert.ok("error" in cleanComment("buy at pump.io now"));
  assert.ok("error" in cleanComment("x".repeat(281)));
  assert.ok("error" in cleanComment(""));
});

test("social posts", () => {
  const morning = morningPostText([{ id: "7", question: "Will BTC close above <100k>?", yesPercent: 62.4, people: 5, closesAt: "" }], "https://ao.test", "Sat 5 Dec");
  assert.match(morning!, /TODAY'S BIG QUESTIONS/);
  assert.match(morning!, /1️⃣ <b>/);
  assert.match(morning!, /62% YES · 38% NO/);
  assert.match(morning!, /&lt;100k&gt;/);
  assert.match(morning!, /👉 ao\.test\/markets\/7/);
  assert.match(morning!, /#AssetOracle/);
  assert.equal(morningPostText([], "x", "y"), null);
  const recap = recapPostText([
    { id: "1", question: "A?", outcome: 1, favourite: "YES" },
    { id: "2", question: "B?", outcome: 1, favourite: "NO" },
    { id: "3", question: "C?", outcome: 3, favourite: null },
  ], "https://ao.test", "Sat 5 Dec");
  assert.match(recap!, /right on <b>1 of 2<\/b>/);
  assert.match(recap!, /✅ crowd was right/);
  assert.match(recap!, /❌ crowd was wrong/);
  assert.match(recap!, /Refunded/);
  assert.match(winnersPostText("2026-11-30", [{ wallet: "0x1234567890abcdef1234567890abcdef12345678", wins: 9, settled: 11 }], "50 USDT", "https://ao.test")!, /🥇 <code>0x1234…5678<\/code> · 9 of 11 right/);
});

test("market of the day is a social post with the question, why it was picked and its link", async () => {
  const { marketOfTheDayPostText } = await import("./engagementRules.js");
  const text = marketOfTheDayPostText({ question: "Will the naira close below ₦1,450?", reason: "Most staked today", marketId: "42" }, "https://testnet.assetoracleapp.xyz", "Sun 6 Dec");
  assert.match(text, /MARKET OF THE DAY/);
  assert.match(text, /Most staked today/);
  assert.match(text, /\/markets\/42/);
  assert.doesNotMatch(text, /Market makers|starting pool/);
});
