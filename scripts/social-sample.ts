// Sends a SAMPLE of the main channel's posts (picture cards with buttons) and the team group's evening recap to the
// TEAM group only, so the team can check the layout before users see it. Sample data, clearly marked SAMPLE.
// Usage (GitHub workflow "Telegram post sample"): TOKEN=… CHAT=… SITE=… POSTS=motd|all npx tsx scripts/social-sample.ts
import { biggestQuestionPost, channelCardSvg, marketOfTheDayPost, weeklyWinnersPost, type ChannelPost } from "../src/services/channelPosts.js";
import { recapPostText } from "../src/services/engagementRules.js";
import { renderCardPng } from "../src/services/postCards.js";
import { replyMarkup } from "../src/services/telegramMessage.js";

const site = process.env.SITE || "https://testnet.assetoracleapp.xyz";
const which = (process.env.POSTS || "motd").trim().toLowerCase();
const now = Date.now();
const hours = (count: number) => new Date(now + count * 3_600_000).toISOString();
const SAMPLE = "🧪 <b>SAMPLE - layout only, not posted to the channel</b>";

const motd = marketOfTheDayPost(
  { question: "Will Bitcoin close above $100,000 on Monday?", reason: "Most backed market", marketId: "12", category: "Digital Assets", closesAt: hours(9) },
  { id: "12", question: "Will Bitcoin close above $100,000 on Monday?", category: "Digital Assets", yesPercent: 64, people: 128, pool: 3420, closesAt: hours(9) },
  site, "USDT", now,
);
const morning = biggestQuestionPost([
  { id: "13", question: "Arsenal vs Chelsea: will Arsenal win?", category: "Sports", yesPercent: 55, people: 212, pool: 5180, closesAt: hours(8) },
  { id: "12", question: "Will Bitcoin close above $100,000 on Monday?", category: "Digital Assets", yesPercent: 64, people: 128, pool: 3420, closesAt: hours(9) },
  { id: "14", question: "Will gold close above $2,700 on Friday?", category: "Economics", yesPercent: 41, people: 76, pool: 1950, closesAt: hours(30) },
  { id: "15", question: "Will Lagos reach 33°C on Sunday?", category: "Regional", yesPercent: 71, people: 34, pool: 620, closesAt: hours(40) },
], site, "USDT", now);
const winners = weeklyWinnersPost("2026-12-07", [
  { wallet: "0x12ab34cd56ef7890a1b2c3d4e5f60718293a4b5c", wins: 9, settled: 11 },
  { wallet: "0x9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", wins: 8, settled: 10 },
  { wallet: "0x0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", wins: 7, settled: 10 },
], "1st 50 USDT, 2nd 30 USDT, 3rd 20 USDT", 5, site);
const recap = recapPostText([
  { id: "9", question: "Will ETH close above $3,600 on 12 Dec?", outcome: 1, favourite: "YES" },
  { id: "10", question: "USD/NGN above 1,480 on 12 Dec?", outcome: 2, favourite: "YES" },
], site, "Sat 13 Dec");

async function telegram(method: string, body: FormData | string): Promise<void> {
  const { TOKEN } = process.env;
  const response = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    ...(typeof body === "string" ? { headers: { "content-type": "application/json" } } : {}),
    body,
  });
  if (!response.ok) throw new Error(`Telegram answered HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
}

async function sendCard(chat: string, post: ChannelPost): Promise<void> {
  const png = await renderCardPng(channelCardSvg(post));
  const form = new FormData();
  form.set("chat_id", chat);
  form.set("caption", `${SAMPLE}\n\n${post.text}`);
  form.set("parse_mode", "HTML");
  const markup = replyMarkup(post.buttons);
  if (markup) form.set("reply_markup", JSON.stringify(markup));
  form.set("photo", new Blob([new Uint8Array(png)], { type: "image/png" }), "card.png");
  await telegram("sendPhoto", form);
}

async function main() {
  const { TOKEN, CHAT } = process.env;
  if (!TOKEN || !CHAT) throw new Error("Telegram secrets missing");
  if (which === "motd" || which === "all") await sendCard(CHAT, motd);
  if (which === "all") {
    if (morning) await sendCard(CHAT, morning);
    if (winners) await sendCard(CHAT, winners);
    if (recap) await telegram("sendMessage", JSON.stringify({ chat_id: CHAT, text: `${SAMPLE}\n\n${recap}`, parse_mode: "HTML", disable_web_page_preview: true }));
  }
  console.log("Samples sent.");
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
