import assert from "node:assert/strict";
import { test } from "node:test";
import { botIdFromToken, linkCodeHash, parseBotCommand } from "./telegramCommands.js";
import { alertsOffPost, connectedPost, helpPost, personalAlertText, tokenText, watchClosingPost, watchOddsPost, watchSettledPost } from "./personalAlertText.js";
import { withPrivateChatLabel } from "./telegramNetworkLabel.js";

test("bot commands: Start with a code links, Start alone or Help explains, Stop unlinks", () => {
  assert.deepEqual(parseBotCommand("/start abcDEF123_-xyz"), { kind: "link", code: "abcDEF123_-xyz" });
  assert.deepEqual(parseBotCommand("/start"), { kind: "help" });
  assert.deepEqual(parseBotCommand("/help"), { kind: "help" });
  assert.deepEqual(parseBotCommand("/stop"), { kind: "stop" });
  assert.equal(parseBotCommand("hello"), null);
  assert.deepEqual(parseBotCommand("/start bad code"), null);
});

test("personal alerts say win, loss, refund and close in plain words, with HTML escaped and a button to the right page", () => {
  const site = "https://example.test";
  const token = { decimals: 6, symbol: "USDT" };
  const win = personalAlertText({ marketId: "7", question: "A < B?", kind: "finalized", outcome: 1 }, { yes: 5n, no: 0n }, site)!;
  assert.match(win.text, /You called it/);
  assert.match(win.text, /A &lt; B\?/);
  assert.deepEqual(win.buttons, [[{ text: "💰 Claim winnings", url: `${site}/claims` }, { text: "📣 Share my win", url: `${site}/markets/7` }]]);
  const loss = personalAlertText({ marketId: "7", question: "Q", kind: "finalized", outcome: 2 }, { yes: 5n, no: 0n }, site)!;
  assert.match(loss.text, /Not this time/);
  assert.match(loss.text, /didn't go your way/);
  assert.match(personalAlertText({ marketId: "7", question: "Q", kind: "finalized", outcome: 3 }, { yes: 5n, no: 0n }, site)!.text, /validators couldn't confirm a YES or NO result\. Every stake is refunded in full/);
  const refund = personalAlertText({ marketId: "7", question: "Q", kind: "refundable" }, { yes: 5n, no: 0n }, site)!;
  assert.match(refund.text, /refundable/);
  const oneSided = personalAlertText({ marketId: "7", question: "Q", kind: "refundable", reason: "one_sided" }, { yes: 5n, no: 0n }, site)!;
  assert.match(oneSided.text, /didn't get enough predictions on both sides/);
  const timedOut = personalAlertText({ marketId: "7", question: "Q", kind: "refundable", reason: "timed_out" }, { yes: 5n, no: 0n }, site)!;
  assert.match(timedOut.text, /No final result came within 30 days/);
  assert.equal(refund.buttons?.[0]?.[0]?.url, `${site}/claims`);
  const closed = personalAlertText({ marketId: "7", question: "Q", kind: "closed" }, { yes: 25_000_000n, no: 0n }, site, token)!;
  assert.match(closed.text, /Market closed/);
  assert.match(closed.text, /Your stake: 25 USDT on YES\./);
  assert.doesNotMatch(personalAlertText({ marketId: "7", question: "Q", kind: "closed" }, { yes: 5n, no: 0n }, site)!.text, /Your stake/);
  assert.equal(tokenText(12_500_000n, 6), "12.5");
  assert.equal(tokenText(750_000n, 6), "0.75");
});

test("watchlist alerts, the connect reply and the stop reply each carry their button", () => {
  const site = "https://example.test";
  assert.match(watchClosingPost("Q", 55.4, "3", site).text, /Closing in under an hour[\s\S]*55% YES/);
  assert.match(watchOddsPost("Q", 41, 58, "3", site).text, /^📈[\s\S]*from 41% to 58%/);
  assert.match(watchOddsPost("Q", 58, 41, "3", site).text, /^📉/);
  assert.match(watchSettledPost("Q", 2, "3", site).text, /settled <b>NO<\/b>/);
  assert.match(connectedPost("0x3f2a00000000000000000000000000000000091c4", site).text, /0x3f2a…91c4/);
  assert.equal(alertsOffPost(site).buttons?.[0]?.[0]?.url, `${site}/portfolio`);
  assert.equal(helpPost("http://localhost:5173").buttons?.length, 0);
});

test("private chats carry the network line on testnet only", () => {
  assert.equal(withPrivateChatLabel("hi", "mainnet", {}), "hi");
  assert.equal(withPrivateChatLabel("hi", "testnet", {}), "<b>🧪 TESTNET</b>\nhi");
});

test("only a fingerprint of a link code is stored, never the code (deep audit D12)", () => {
  const code = "abcDEF123_-xyz";
  assert.match(linkCodeHash(code), /^[0-9a-f]{64}$/);
  assert.notEqual(linkCodeHash(code), code);
  assert.equal(linkCodeHash(code), linkCodeHash(code));
  assert.notEqual(linkCodeHash(code), linkCodeHash(`${code}x`));
});

test("each bot is told apart by the ID before the colon in its token, never by the secret part", () => {
  assert.equal(botIdFromToken("123456789:AAEexampleSecret_part-1"), "123456789");
  assert.equal(botIdFromToken("  987654321:BBother  "), "987654321");
  assert.equal(botIdFromToken(""), null);
  assert.equal(botIdFromToken(undefined), null);
  assert.equal(botIdFromToken("not-a-token"), null);
});
