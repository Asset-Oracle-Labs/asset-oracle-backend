import { strict as assert } from "node:assert";
import test from "node:test";
import { withNetworkLabel } from "./telegramNetworkLabel.js";

test("every Telegram message says which network it comes from", () => {
  assert.equal(withNetworkLabel("Vote needed", false, "testnet", {}), "🧪 TESTNET\nVote needed");
  assert.equal(withNetworkLabel("<b>Vote</b>", true, "mainnet", {}), "<b>🟢 MAINNET</b>\n<b>Vote</b>");
});

test("the label is added once and can be switched off", () => {
  const once = withNetworkLabel("Hi", true, "mainnet", {});
  assert.equal(withNetworkLabel(once, true, "mainnet", {}), once);
  assert.equal(withNetworkLabel("Hi", false, "mainnet", { TELEGRAM_NETWORK_LABEL: "off" }), "Hi");
});
