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

test("weekly competition ranks by win rate with a minimum, not by wins (deep audit D3)", async () => {
  const { competitionMinSettled, rankCompetition } = await import("./engagementRules.js");
  const ranked = rankCompetition([
    { wallet: "0xfarm1", wins: 50, settled: 100 },
    { wallet: "0xfarm2", wins: 50, settled: 100 },
    { wallet: "0xskill", wins: 9, settled: 12 },
    { wallet: "0xlucky", wins: 3, settled: 3 },
  ], 10);
  assert.deepEqual(ranked.map((row) => row.wallet), ["0xskill", "0xfarm1", "0xfarm2"]);
  assert.equal(ranked[0].winRate, 75);
  assert.equal(ranked[0].rank, 1);
  assert.equal(competitionMinSettled({}), 10);
  assert.equal(competitionMinSettled({ COMPETITION_MIN_SETTLED: "20" }), 20);
  assert.equal(competitionMinSettled({ COMPETITION_MIN_SETTLED: "1" }), 10);
});

test("wallets that keep taking each other's opposite side are flagged (deep audit D3)", async () => {
  const { oppositeSideFlags } = await import("./engagementRules.js");
  const picks: Array<{ wallet: string; marketId: string; side: "YES" | "NO" }> = [];
  for (let market = 1; market <= 6; market += 1) {
    picks.push({ wallet: "0xa", marketId: String(market), side: "YES" }, { wallet: "0xb", marketId: String(market), side: "NO" });
    picks.push({ wallet: "0xc", marketId: String(market), side: market % 2 ? "YES" : "NO" });
  }
  const flags = oppositeSideFlags(picks, ["0xa", "0xc"]);
  assert.deepEqual(flags.get("0xa"), [{ other: "0xb", opposite: 6, shared: 6 }]);
  assert.equal(flags.has("0xc"), false); // half the time on each side: not flagged
  assert.equal(oppositeSideFlags(picks.slice(0, 6), ["0xa"]).size, 0); // too few shared markets
});

test("the owner's competition review lists flags and says nothing goes out before approval (deep audit D3)", async () => {
  const { competitionReviewText } = await import("./engagementRules.js");
  const text = competitionReviewText("2026-12-07", [
    { rank: 1, wallet: "0x1111111111111111111111111111111111111111", wins: 9, settled: 12, winRate: 75, flags: [{ other: "0x2222222222222222222222222222222222222222", opposite: 6, shared: 6 }] },
  ], 10, "1st 50 USDT") ?? "";
  assert.match(text, /ranked by win rate, at least 10 settled/);
  assert.match(text, /took the other side of <code>0x2222…2222<\/code> on 6 of 6/);
  assert.match(text, /Nothing goes to the social group until you approve/);
  assert.equal(competitionReviewText("2026-12-07", [], 10, null), null);
});
