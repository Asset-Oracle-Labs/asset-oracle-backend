import { test } from "node:test";
import assert from "node:assert/strict";
import { asiReading, cleanApiKey, closeForObservation, expectedCloseDate, lagosDateHour, nextSessionOpenMs, parseAsiCloses, parseIndexValue, ngnMarketEvidence, indexRows, listedIndices } from "./ngnMarketProvider.js";

// Mon 21 to Fri 25 Dec 2026 is a short week: 25 Dec is a holiday, so the closes are 21, 22, 23, 24 Dec.
const closes = [
  { date: "2026-12-24", asi: 246_000 },
  { date: "2026-12-23", asi: 245_000 },
  { date: "2026-12-22", asi: 244_500 },
  { date: "2026-12-21", asi: 244_000 },
  { date: "2026-12-18", asi: 240_000 },
  { date: "2026-12-17", asi: 239_000 },
  { date: "2026-12-16", asi: 238_000 },
];
const lagos = (iso: string) => Date.parse(`${iso}+01:00`);

test("a morning reading is about the previous trading day's close; from 15:00 Lagos about that day's own", () => {
  assert.equal(lagosDateHour(lagos("2026-12-23T07:00:00")).hour, 7);
  assert.equal(closeForObservation(closes, lagos("2026-12-23T07:00:00"))?.date, "2026-12-22");
  assert.equal(closeForObservation(closes, lagos("2026-12-23T15:30:00"))?.date, "2026-12-23");
  // Monday morning reads Friday's close (Christmas and the weekend in between).
  assert.equal(closeForObservation(closes, lagos("2026-12-28T07:00:00"))?.date, "2026-12-24");
  assert.equal(closeForObservation(closes, lagos("2026-12-16T07:00:00")), null);
});

test("ASI close and week move are worked out from the dated closes", () => {
  assert.deepEqual(asiReading(closes, "close", lagos("2026-12-23T07:00:00")), { index: "ASI", metric: "close", value: 244_500, close_date: "2026-12-22", source_credit: "NGN Market" });
  const week = asiReading(closes, "week_abs_change_pct", lagos("2026-12-24T07:00:00"));
  // 23 Dec (245,000) against 16 Dec (238,000): 2.9412% either way.
  assert.equal(week.close_date, "2026-12-23");
  assert.equal(week.start_close_date, "2026-12-16");
  assert.equal(week.value, 2.9412);
});

test("an ASI list that stops days before the close a market is about is waited on, not settled on an older close", () => {
  const stale = closes.filter((row) => row.date <= "2026-12-17");
  assert.throws(() => asiReading(stale, "close", lagos("2026-12-24T07:00:00")), /has not filed/);
  assert.equal(expectedCloseDate(lagos("2026-12-28T07:00:00")).earliest, "2026-12-21");
});

test("the next NGX session opens at 10:00 Lagos on the next weekday", () => {
  assert.equal(nextSessionOpenMs(lagos("2026-12-23T07:00:00")), lagos("2026-12-23T10:00:00"));
  assert.equal(nextSessionOpenMs(lagos("2026-12-23T11:00:00")), lagos("2026-12-24T10:00:00"));
  assert.equal(nextSessionOpenMs(lagos("2026-12-26T07:00:00")), lagos("2026-12-28T10:00:00"));
});

test("replies are read as documented, and indices are found by NGX's symbol, NGN Market's spelling or the name", () => {
  const dates = { success: true, data: { count: 2, data: [{ date: "2026-04-17", asi: 105432.18 }, { date: "2026-04-16", asi: 104555.74 }, { date: "bad", asi: 1 }] } };
  assert.deepEqual(parseAsiCloses(dates), [{ date: "2026-04-17", asi: 105432.18 }, { date: "2026-04-16", asi: 104555.74 }]);
  assert.throws(() => parseAsiCloses({ success: false, error: { code: "QUOTA_EXCEEDED" } }), /QUOTA_EXCEEDED/);
  const indices = { success: true, data: [
    { symbol: "NGX30", name: "NGX 30 Index", value: 2841.45, change_pct: 0.42 },
    { symbol: "NGXCONG", name: "NGX Consumer Goods Index", value: 1504.88, change_pct: 0.11 },
    { symbol: "NGXINDG", name: "NGX Industrial Goods Index", value: 3278.6, change_pct: 0.65 },
    { symbol: "NGXPENSION", name: "NGX Pension Index", value: 12028.02 },
    { symbol: "NGXPENBRD", name: "NGX Pension Broad Index", value: 4934.05 },
    { symbol: "XYZ", name: "NGX Oil Gas Index", value: 5757.65 },
  ] };
  assert.equal(parseIndexValue(indices, "NGXCNSMRGDS").value, 1504.88);
  assert.equal(parseIndexValue(indices, "NGXINDUSTR").value, 3278.6);
  assert.equal(parseIndexValue(indices, "NGXPENSION").value, 12028.02);
  assert.equal(parseIndexValue(indices, "NGXOILGAS").value, 5757.65);
  assert.throws(() => parseIndexValue(indices, "NGXINS"), /no value/);
});

test("Consumer Goods is never confused with the Corporate Governance index, and NGX's own symbol wins over an alias", () => {
  const reply = { success: true, data: [
    { symbol: "NGXCG", name: "NGX Corporate Governance Index", value: 4100.5 },
    { symbol: "NGXCONG", name: "NGX Consumer Goods Index", value: 1504.88 },
  ] };
  assert.equal(parseIndexValue(reply, "NGXCNSMRGDS").value, 1504.88);
  const both = { success: true, data: [...reply.data, { symbol: "NGXCNSMRGDS", name: "NGX Consumer Goods Index", value: 1505.1 }] };
  assert.equal(parseIndexValue(both, "NGXCNSMRGDS").value, 1505.1);
});

test("an /indices reply wrapped once more, or with numbers as text, is still read, and a miss lists what came back", () => {
  const nested = { success: true, data: { count: 2, data: [
    { symbol: "NGXOILGAS", name: "NGX Oil & Gas Index", value: "5,757.65", change_pct: "0.42%" },
    { code: "NGXINS", name: "NGX Insurance Index", close: 912.4 },
  ] } };
  assert.equal(parseIndexValue(nested, "NGXOILGAS").value, 5757.65);
  assert.equal(parseIndexValue(nested, "NGXOILGAS").change_pct, 0.42);
  assert.equal(parseIndexValue(nested, "NGXINS").value, 912.4);
  assert.equal(indexRows({ success: true, data: { indices: [{ symbol: "NGX30" }] } }).length, 1);
  assert.throws(() => indexRows({ success: false, error: { code: "PLAN_REQUIRED" } }), /PLAN_REQUIRED/);
  assert.throws(() => parseIndexValue(nested, "NGXPENSION"), /it lists NGXOILGAS \(NGX Oil & Gas Index, value\); NGXINS/);
  assert.equal(listedIndices([]), "no indices");
  assert.equal(listedIndices([{ symbol: "<b>X</b>", name: "a\nb" }]), "BX/B (ab, no value)");
});

test("sector evidence is refused once the next NGX session has opened, and asked-for numbers are checked first", async () => {
  await assert.rejects(ngnMarketEvidence("NGXOILGAS", "close", lagos("2026-12-23T07:00:00"), lagos("2026-12-23T10:05:00")), /Too late/);
  await assert.rejects(ngnMarketEvidence("NGXOILGAS", "week_abs_change_pct", lagos("2026-12-23T07:00:00"), lagos("2026-12-23T07:10:00")), /Only the All-Share/);
  await assert.rejects(ngnMarketEvidence("ASI", "close", lagos("2026-12-23T07:00:00"), lagos("2026-12-23T06:00:00")), /Too early/);
  await assert.rejects(ngnMarketEvidence("bad index!", "close", 0, 1), /index symbol/);
});

test("pasted keys are accepted in any plain form, with a stray Bearer or quotes dropped", () => {
  assert.equal(cleanApiKey("ngm_live_AbC123-xyz.9"), "ngm_live_AbC123-xyz.9");
  assert.equal(cleanApiKey("  Bearer ngm_live_abcdef12  "), "ngm_live_abcdef12");
  assert.equal(cleanApiKey('"mansa_live_sk_abcdef1234"'), "mansa_live_sk_abcdef1234");
  assert.equal(cleanApiKey("has space inside"), null);
  assert.equal(cleanApiKey(""), null);
  assert.equal(cleanApiKey(undefined), null);
});
