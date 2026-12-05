// Sends a SAMPLE of the social group posts (morning big questions, evening results, weekly winners) to the admin
// group, so the owner can see the layout before real posts go out. Sample data only; nothing is posted publicly.
// Usage (GitHub workflow "Social post sample"): TOKEN=… CHAT=… SITE=… npx tsx scripts/social-sample.ts
import { morningPostText, recapPostText, winnersPostText } from "../src/services/engagementRules.js";

const site = process.env.SITE || "https://testnet.assetoracleapp.xyz";
const label = "Sat 5 Dec";
const posts = [
  morningPostText([
    { id: "12", question: "Will BTC close above $98,000 on 5 Dec?", yesPercent: 62, people: 14, closesAt: "2026-12-05T17:00:00Z" },
    { id: "13", question: "Arsenal vs Chelsea: will Arsenal win?", yesPercent: 48, people: 9, closesAt: "2026-12-05T19:30:00Z" },
    { id: "14", question: "Will Lagos reach 33°C on 6 Dec?", yesPercent: 71, people: 6, closesAt: "2026-12-05T22:00:00Z" },
  ], site, label),
  recapPostText([
    { id: "9", question: "Will ETH close above $3,600 on 4 Dec?", outcome: 1, favourite: "YES" },
    { id: "10", question: "USD/NGN above 1,480 on 4 Dec?", outcome: 2, favourite: "YES" },
    { id: "11", question: "Will Kenya's inflation print above 4.5%?", outcome: 2, favourite: "NO" },
  ], site, label),
  winnersPostText("2026-11-30", [
    { wallet: "0x12ab34cd56ef7890a1b2c3d4e5f60718293a4b5c", wins: 9, settled: 11 },
    { wallet: "0x9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", wins: 8, settled: 10 },
    { wallet: "0x0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", wins: 7, settled: 10 },
  ], "1st 50 USDT, 2nd 30 USDT, 3rd 20 USDT", site),
];

async function main() {
  const { TOKEN, CHAT } = process.env;
  if (!TOKEN || !CHAT) throw new Error("Telegram secrets missing");
  for (const post of posts) {
    if (!post) continue;
    const response = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: CHAT, text: `🧪 <b>SAMPLE</b> (social group layout)\n\n${post}`, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    if (!response.ok) throw new Error(`Telegram answered HTTP ${response.status}`);
  }
  console.log("Samples sent.");
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
