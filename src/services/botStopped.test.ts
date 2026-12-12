import test from "node:test";
import assert from "node:assert/strict";
import { BOT_STOPPED_AFTER_MS, botStoppedMessage, botStoppedMinutes } from "./botStopped.js";

test("the bot counts as stopped only after 30 minutes with no finished run", () => {
  const now = Date.parse("2026-12-12T17:00:00Z");
  assert.equal(botStoppedMinutes(null, now), null);
  assert.equal(botStoppedMinutes(new Date(now - BOT_STOPPED_AFTER_MS + 1000), now), null);
  assert.equal(botStoppedMinutes(new Date(now - BOT_STOPPED_AFTER_MS), now), 30);
  assert.equal(botStoppedMinutes(new Date("2026-12-11T23:10:00Z"), now), 1070);
});

test("the stopped-bot alert gives the last run in Lagos time and what to do", () => {
  const text = botStoppedMessage("mainnet", new Date("2026-12-11T23:10:00Z"), 1070);
  assert.match(text, /Bot \(mainnet\) has stopped/);
  assert.match(text, /2026-12-12 00:10/);
  assert.match(text, /17 hours/);
  assert.match(text, /Render/);
});
