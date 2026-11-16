import assert from "node:assert/strict";
import { test } from "node:test";
import { buildChangeExpiryMessage, buildClosedDigest, buildCouldNotDigest } from "./lifecycleAlerts.js";

test("closed digest announces the markets the bot closed", () => {
  assert.match(buildClosedDigest([{ marketId: "7", question: "Q?" }]), /1 market was closed by the bot/);
});

test("could-not digest tells validators which action to take", () => {
  const close = buildCouldNotDigest([{ action: "close", marketId: "7", question: "Q?" }]);
  assert.match(close, /could not close 1 market/);
  assert.match(close, /Validators: please close this market/);
  const finalize = buildCouldNotDigest([{ action: "finalize", marketId: "8", question: "A?" }, { action: "finalize", marketId: "9", question: "B?" }]);
  assert.match(finalize, /could not finalize 2 markets/);
  assert.match(finalize, /please finalize these markets/);
});

test("change expiry message counts closed and refunded proposals", () => {
  assert.equal(buildChangeExpiryMessage(1, 0), "🧹 1 proposal was closed because the requested changes were not made in time.");
  assert.match(buildChangeExpiryMessage(1, 2), /3 proposals were closed.* 2 had the proposal fee refunded/);
});
