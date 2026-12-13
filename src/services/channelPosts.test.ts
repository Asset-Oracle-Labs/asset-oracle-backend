import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  biggestQuestionPost, categoryEmoji, channelCardSvg, lagosClock, lagosDayWord, marketOfTheDayPost, motdWhy, tokenAmount, weekLabel,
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

test("today's biggest question: the top market on the card, up to four more in the caption, two buttons", () => {
  const post = biggestQuestionPost([market("1", { question: "Will <Arsenal> win?" }), market("2", { category: "Economics", yesPercent: 41.4 })], site, "USDT", now)!;
  assert.match(post.text, /^🔮 <b>Today's biggest question<\/b>\n<b>Will &lt;Arsenal&gt; win\?<\/b>/);
  assert.match(post.text, /👥 212 predictors {2}· {2}💰 5,180 USDT pool/);
  assert.match(post.text, /⏰ Closes today at 6:00 PM \(Lagos\)/);
  assert.match(post.text, /<b>Also on the board today<\/b>\n📈 Question 2\? · 41% YES/);
  assert.doesNotMatch(post.text, /#AssetOracle|━/);
  assert.deepEqual(post.buttons, [
    [{ text: "🔮 Make your prediction", url: `${site}/markets/1` }],
    [{ text: "📊 All of today's markets", url: `${site}/markets` }],
  ]);
  assert.equal(post.card.kind, "question");
  assert.equal(biggestQuestionPost([], site, "USDT", now), null);
});

test("a long list is cut so the caption stays under Telegram's limit", () => {
  const long = "x".repeat(230);
  const post = biggestQuestionPost([1, 2, 3, 4, 5].map((n) => market(String(n), { question: `${long} ${n}?` })), site, "USDT", now)!;
  assert.ok(post.text.length <= 1000, String(post.text.length));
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
  assert.equal(weeklyWinnersPost("2026-12-07", [], null, 5, site), null);
});

test("every card is an SVG of the right size, with the question's text escaped", () => {
  const svg = channelCardSvg(biggestQuestionPost([market("1", { question: "Is A < B & C?" })], site, "USDT", now)!);
  assert.match(svg, /^<svg[^>]*viewBox="0 0 1200 675"/);
  assert.match(svg, /A &lt; B &amp; C/);
});
