import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  categoryEmoji, channelCardSvg, lagosClock, lagosDayWord, marketOfTheDayPost, motdWhy, prizesByPlace, tokenAmount, weekLabel,
  weeklyWinnersPost, type ChannelMarket,
} from "./channelPosts.js";

const site = "https://assetoracleapp.xyz";
// Saturday 13 Dec 2026, 10:00 Lagos.
const now = Date.UTC(2026, 11, 13, 9, 0);
const market = (id: string, extra: Partial<ChannelMarket> = {}): ChannelMarket => ({
  id, question: `Question ${id}?`, category: "Sports", yesPercent: 55, people: 212, pool: 5180, closesAt: "2026-12-13T17:00:00.000Z", ...extra,
});

test("Lagos clock and day words", () => {
  assert.equal(lagosClock("2026-12-13T17:00:00.000Z"), "6:00 PM");
  assert.equal(lagosClock("2026-12-13T23:30:00.000Z"), "12:30 AM");
  assert.equal(lagosDayWord("2026-12-13T17:00:00.000Z", now), "today");
  assert.equal(lagosDayWord("2026-12-13T23:30:00.000Z", now), "tomorrow");
  assert.equal(lagosDayWord("2026-12-20T12:00:00.000Z", now), "20 Dec");
  assert.equal(lagosDayWord("2026-12-20T12:00:00.000Z", now, true), "20 December");
  assert.equal(tokenAmount(3420), "3,420");
  assert.equal(tokenAmount(12.5), "12.5");
  assert.equal(tokenAmount(0), "0");
  assert.equal(categoryEmoji("Digital Assets"), "🪙");
  assert.equal(categoryEmoji(null), "🔹");
});

test("the daily biggest-question post is gone for good (owner, 19 Dec 2026)", async () => {
  const posts = await import("./channelPosts.js");
  assert.equal("biggestQuestionPost" in posts, false);
});

test("market of the day: why it was picked, the crowd, and one button; without stakes it asks for the first prediction", () => {
  const post = marketOfTheDayPost({ question: "Will BTC close above $100k?", reason: "Most backed market", marketId: "12", category: "Digital Assets", closesAt: "2026-12-14T17:00:00.000Z" },
    market("12", { people: 128, pool: 3420 }), site, "USDT", now);
  assert.match(post.text, /^⭐ <b>Market of the day<\/b>/);
  assert.match(post.text, /💡 <i>The most backed market right now\.<\/i>/);
  assert.deepEqual(post.buttons, [[{ text: "⭐ Predict on this market", url: `${site}/markets/12` }]]);
  const empty = marketOfTheDayPost({ question: "Q?", reason: "Big match", marketId: null, category: null, closesAt: "2026-12-14T17:00:00.000Z" }, null, site, "USDT", now);
  assert.match(empty.text, /No predictions yet/);
  assert.match(empty.text, /Closes tomorrow/);
  assert.equal(empty.buttons?.[0]?.[0]?.url, `${site}/markets`);
  assert.equal(empty.card.kind === "question" && empty.card.spec.yesPercent, null);
  assert.equal(motdWhy("Something new"), "Something new");
});

test("weekly winners: medals, the week in words, prizes and two buttons", () => {
  assert.equal(weekLabel("2026-12-07"), "Week of 7 to 13 December");
  assert.equal(weekLabel("2026-12-28"), "Week of 28 December to 3 January");
  const post = weeklyWinnersPost("2026-12-07", [{ wallet: "0x1234567890abcdef1234567890abcdef12345678", wins: 9, settled: 11 }], "50 USDT", 5, site)!;
  assert.match(post.text, /🥇 <code>0x1234…5678<\/code> {2}9 of 11 right/);
  assert.match(post.text, /🎁 Prizes: 50 USDT/);
  assert.equal(post.buttons?.[0]?.length, 2);
  assert.equal(post.card.kind === "winners" && post.card.spec.rows[0].rate, "82%");
  assert.equal(post.card.kind === "winners" && post.card.spec.rows[0].prize, null);
  assert.match(post.card.kind === "winners" ? post.card.spec.foot : "", /^Prizes: 50 USDT · ranked by win rate$/);
  assert.equal(weeklyWinnersPost("2026-12-07", [], null, 5, site), null);
});

test("weekly winners: prizes written per place go under each place on the card", () => {
  assert.deepEqual(prizesByPlace("1st 50 USDT, 2nd 30 USDT, 3rd 20 USDT"), ["50 USDT", "30 USDT", "20 USDT"]);
  assert.deepEqual(prizesByPlace("1st: 100 USDT; 2nd: 50 USDT; 3rd: 25 USDT"), ["100 USDT", "50 USDT", "25 USDT"]);
  assert.equal(prizesByPlace("100 USDT shared"), null);
  assert.equal(prizesByPlace(null), null);
  const wallets = ["0x12ab34cd56ef7890a1b2c3d4e5f60718293a4b5c", "0x9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", "0x0a1b2c3d4e5f60718293a4b5c6d7e8f901234567"];
  const post = weeklyWinnersPost("2026-12-07", wallets.map((wallet, index) => ({ wallet, wins: 9 - index, settled: 10 })), "1st 50 USDT, 2nd 30 USDT, 3rd 20 USDT", 5, site)!;
  assert.deepEqual(post.card.kind === "winners" && post.card.spec.rows.map((row) => row.prize), ["50 USDT", "30 USDT", "20 USDT"]);
  const svg = channelCardSvg(post);
  assert.match(svg, /PRIZE {2}50 USDT/);
  assert.match(svg, /1ST PLACE[\s\S]*2ND PLACE[\s\S]*3RD PLACE/);
  assert.match(svg, /WEEKLY WINNERS/);
});

test("every card is an SVG of the right size, with the question's text escaped", () => {
  const svg = channelCardSvg(marketOfTheDayPost({ question: "Is A < B & C?", reason: "Big match", marketId: "1", category: "Sports", closesAt: "2026-12-14T17:00:00.000Z" }, market("1"), site, "USDT", now));
  assert.match(svg, /^<svg[^>]*viewBox="0 0 1200 675"/);
  assert.match(svg, /A &lt; B &amp; C/);
});
