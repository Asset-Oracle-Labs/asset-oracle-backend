import test from "node:test";
import assert from "node:assert/strict";
import { adminCard, shortAddress } from "./adminMessages.js";

test("admin card: bold title, escaped lines, a table for facts, an action line", () => {
  const html = adminCard({
    icon: "⛽", title: "Gas <low>",
    lines: ["Left & right", null, ""],
    facts: [["Wallet", "0xabc"], ["Left", "0.1 RWA"], ["Empty", ""]],
    action: "Send RWA to it.",
    tagOwner: false,
  });
  const lines = html.split("\n");
  assert.equal(lines[0], "<b>⛽ Gas &lt;low&gt;</b>");
  assert.equal(lines[1], "Left &amp; right");
  assert.match(html, /<table border="1" data-w="[0-9,]+"><tr><th>Item<\/th><th>Value<\/th><\/tr><tr><td>Wallet<\/td><td>0xabc<\/td><\/tr>/);
  assert.doesNotMatch(html, /Empty/);
  assert.match(html, /\n\n👉 Send RWA to it\.$/);
  assert.doesNotMatch(html, /\n\n\n/);
});

test("admin card: own table, no blank line right after the title", () => {
  const html = adminCard({
    icon: "📊", title: "Summary",
    table: { columns: [{ header: "Wallet", width: 10 }, { header: "RWA", width: 6 }], rows: [["Bot", "1.000"]] },
  });
  assert.ok(html.startsWith("<b>📊 Summary</b>\n<table"));
  assert.equal(shortAddress("0x1234567890abcdef1234567890abcdef12345678"), "0x1234…5678");
});
