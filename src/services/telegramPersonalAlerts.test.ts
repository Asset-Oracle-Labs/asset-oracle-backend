import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
process.env.TELEGRAM_BOT_TOKEN ||= "123:unit-test";
const { telegramAlertsAvailable } = await import("./telegramLinks.js");

test("personal Telegram alerts belong to mainnet when both networks share one bot", () => {
  assert.equal(telegramAlertsAvailable({}, "mainnet"), true);
  assert.equal(telegramAlertsAvailable({}, "testnet"), false);
  assert.equal(telegramAlertsAvailable({ TELEGRAM_PERSONAL_ALERTS_ENABLED: "true" }, "testnet"), true);
  assert.equal(telegramAlertsAvailable({ TELEGRAM_PERSONAL_ALERTS_ENABLED: "false" }, "mainnet"), false);
});
