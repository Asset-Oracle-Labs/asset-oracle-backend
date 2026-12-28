import { test } from "node:test";
import assert from "node:assert/strict";
import { apifyMonthlyCapUsd, apifyRunFits, apifySpendUsd, mansaEvidence, nameKey, pickValue, replyRows } from "./mansaProvider.js";

const jse = replyRows({ success: true, data: [
  { code: "J200", name: "FTSE/JSE Top 40 Index", value: 82_500.5, updated_at: "2026-12-24T15:30:00.000Z" },
  { code: "J203", name: "FTSE/JSE All Share Index", value: 90_100 },
  { code: "J210", name: "FTSE/JSE Resource 10", value: 50_000 },
] });

test("the All-Share index Mansa lists for JSE and Nairobi is found by \"All Share\"", () => {
  assert.equal(pickValue(replyRows({ data: [{ name: "JSE All Share Index", value: 101_234.5 }] }), { exchangeCode: "JSE", indexName: "All Share" }).value, 101_234.5);
  assert.equal(pickValue(replyRows({ data: [{ name: "NSE All-Share Index", value: 182.3 }] }), { exchangeCode: "NSE", indexName: "All Share" }).value, 182.3);
});

test("an index is found by its code, its name or the words asked for", () => {
  assert.equal(pickValue(jse, { exchangeCode: "JSE", indexName: "Top 40" }).value, 82_500.5);
  assert.equal(pickValue(jse, { exchangeCode: "JSE", indexName: "J203" }).value, 90_100);
  assert.equal(pickValue(jse, { exchangeCode: "JSE", indexName: "Top 40" }).updatedAt, "2026-12-24T15:30:00.000Z");
  assert.throws(() => pickValue(jse, { exchangeCode: "JSE", indexName: "Top 100" }), /no JSE index matching "Top 100"; it lists .*FTSE\/JSE Resource 10/);
  // Two different indices that both fit are refused, not guessed.
  const twoFits = [...jse, { code: "J200C", name: "FTSE/JSE Top 40 Capped", value: 1 }];
  assert.throws(() => pickValue(twoFits, { exchangeCode: "JSE", indexName: "Top 40" }), /More than one/);
  assert.equal(nameKey("EGX 30"), "egx30");
});

test("a share is found by its ticker in Mansa's reply or in the Apify actor's bare list", () => {
  const mansa = replyRows({ data: [{ symbol: "JSE:MTN", ticker: "MTN", name: "MTN Group", price: 112.4 }, { symbol: "JSE:NOPE", status: "error" }] });
  assert.equal(pickValue(mansa, { exchangeCode: "JSE", ticker: "MTN" }).value, 112.4);
  const apify = replyRows([{ ticker: "MTN", exchange: "JSE", price: 113, retrieved_at: "2026-12-28T06:10:00.000Z" }]);
  assert.equal(pickValue(apify, { exchangeCode: "JSE", ticker: "mtn" }).value, 113);
  assert.throws(() => pickValue(apify, { exchangeCode: "JSE", ticker: "NPN" }), /no price/);
});

test("the Apify budget: no run starts that could pass this network's cap", () => {
  assert.equal(apifySpendUsd({ runs: 10, results: 100 }), 10 * 0.005 + 100 * 0.015);
  assert.equal(apifyRunFits({ runs: 0, results: 0 }, 40, 2), true);
  // $1.40 spent: a 40-row run ($0.605) would pass $2, a one-share run ($0.02) would not.
  assert.equal(apifyRunFits({ runs: 40, results: 80 }, 40, 2), false);
  assert.equal(apifyRunFits({ runs: 40, results: 80 }, 1, 2), true);
  const before = process.env.MANSA_APIFY_MONTHLY_CAP_USD;
  process.env.MANSA_APIFY_MONTHLY_CAP_USD = "9";
  assert.equal(apifyMonthlyCapUsd(), 5);
  delete process.env.MANSA_APIFY_MONTHLY_CAP_USD;
  assert.equal(apifyMonthlyCapUsd(), 2);
  if (before !== undefined) process.env.MANSA_APIFY_MONTHLY_CAP_USD = before;
});

test("evidence is refused before the reading time and more than 50 minutes after it", async () => {
  const at = Date.parse("2026-12-28T06:00:00Z");
  await assert.rejects(mansaEvidence({ exchangeCode: "JSE", indexName: "Top 40" }, at, at - 1), /Too early/);
  await assert.rejects(mansaEvidence({ exchangeCode: "JSE", indexName: "Top 40" }, at, at + 51 * 60_000), /Too late/);
  await assert.rejects(mansaEvidence({ exchangeCode: "J", indexName: "Top 40" }, at, at), /exchangeCode/);
});
