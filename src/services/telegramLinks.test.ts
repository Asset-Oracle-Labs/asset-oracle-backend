import assert from "node:assert/strict";
import { test } from "node:test";
import { botIdFromToken, linkCodeHash, parseBotCommand } from "./telegramCommands.js";
import { personalAlertText } from "./personalAlertText.js";

test("bot commands: Start with a code links, Start alone or Help explains, Stop unlinks", () => {
  assert.deepEqual(parseBotCommand("/start abcDEF123_-xyz"), { kind: "link", code: "abcDEF123_-xyz" });
  assert.deepEqual(parseBotCommand("/start"), { kind: "help" });
  assert.deepEqual(parseBotCommand("/help"), { kind: "help" });
  assert.deepEqual(parseBotCommand("/stop"), { kind: "stop" });
  assert.equal(parseBotCommand("hello"), null);
  assert.deepEqual(parseBotCommand("/start bad code"), null);
});

test("personal alerts say win, loss, refund and close in plain words, with HTML escaped", () => {
  const site = "https://example.test";
  const win = personalAlertText({ marketId: "7", question: "A < B?", kind: "finalized", outcome: 1 }, { yes: 5n, no: 0n }, site)!;
  assert.match(win, /You called it/);
  assert.match(win, /A &lt; B\?/);
  assert.match(personalAlertText({ marketId: "7", question: "Q", kind: "finalized", outcome: 2 }, { yes: 5n, no: 0n }, site)!, /didn't go your way/);
  assert.match(personalAlertText({ marketId: "7", question: "Q", kind: "finalized", outcome: 3 }, { yes: 5n, no: 0n }, site)!, /INVALID/);
  assert.match(personalAlertText({ marketId: "7", question: "Q", kind: "refundable" }, { yes: 5n, no: 0n }, site)!, /refundable/);
  assert.match(personalAlertText({ marketId: "7", question: "Q", kind: "closed" }, { yes: 5n, no: 0n }, site)!, /has closed/);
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
