import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBotCommand } from "./telegramLinks.js";
import { personalAlertText } from "./personalMarketAlerts.js";
import { readFaucetConfig } from "./testUsdcFaucet.js";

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

test("faucet is testnet-only and needs its wallet key; the amount is bounded", () => {
  const key = "0x" + "1".repeat(64);
  assert.equal(readFaucetConfig({ TEST_USDC_FAUCET_PRIVATE_KEY: key }, true).enabled, true);
  assert.equal(readFaucetConfig({ TEST_USDC_FAUCET_PRIVATE_KEY: key }, false).enabled, false);
  assert.equal(readFaucetConfig({}, true).enabled, false);
  assert.equal(readFaucetConfig({ TEST_USDC_FAUCET_PRIVATE_KEY: key, TEST_USDC_FAUCET_AMOUNT: "5000" }, true).amountWhole, 100);
  assert.equal(readFaucetConfig({ TEST_USDC_FAUCET_PRIVATE_KEY: key }, true).amountWhole, 20);
});
