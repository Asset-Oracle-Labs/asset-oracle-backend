import { test } from "node:test";
import assert from "node:assert/strict";
import { botAutomationEnabled, botAutomationStatus } from "./automationSwitch.js";

test("testnet runs unless switched off", () => {
  assert.equal(botAutomationEnabled({}, "testnet"), true);
  assert.equal(botAutomationEnabled({ BOT_ENABLED: "false" }, "testnet"), false);
  assert.equal(botAutomationEnabled({ BOT_ENABLED: " OFF " }, "testnet"), false);
});

test("mainnet stays off until switched on", () => {
  assert.equal(botAutomationEnabled({}, "mainnet"), false);
  assert.equal(botAutomationEnabled({ BOT_ENABLED: "maybe" }, "mainnet"), false);
  assert.equal(botAutomationEnabled({ BOT_ENABLED: "true" }, "mainnet"), true);
  assert.equal(botAutomationEnabled({ BOT_ENABLED: "false" }, "mainnet"), false);
  assert.match(botAutomationStatus({}, "mainnet"), /BOT_ENABLED=true/);
});
