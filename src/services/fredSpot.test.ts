import assert from "node:assert/strict";
import test from "node:test";
import { parseFredLatestValue } from "./fredSpot.js";

test("parseFredLatestValue reads the newest numeric observation", () => {
  assert.equal(parseFredLatestValue({ observations: [{ date: "2026-11-13", value: "4.12" }] }), 4.12);
});

test("parseFredLatestValue skips FRED's missing-value marker and uses the next observation", () => {
  assert.equal(parseFredLatestValue({ observations: [{ value: "." }, { value: "61.5" }] }), 61.5);
});

test("parseFredLatestValue returns null for unusable responses", () => {
  assert.equal(parseFredLatestValue(null), null);
  assert.equal(parseFredLatestValue({}), null);
  assert.equal(parseFredLatestValue({ observations: [{ value: "." }] }), null);
  assert.equal(parseFredLatestValue({ observations: [{ value: "-3" }] }), null);
});

test("signed FRED values (changes, gaps) keep zero and negative readings", async () => {
  const { isSignedFredQuery } = await import("./fredSpot.js");
  assert.equal(parseFredLatestValue({ observations: [{ value: "-0.12" }] }, true), -0.12);
  assert.equal(parseFredLatestValue({ observations: [{ value: "0" }] }, true), 0);
  assert.equal(isSignedFredQuery({ seriesId: "PAYEMS", units: "chg" }), true);
  assert.equal(isSignedFredQuery({ seriesId: "T10Y2Y" }), true);
  assert.equal(isSignedFredQuery({ seriesId: "DGS10" }), false);
  assert.equal(isSignedFredQuery({ seriesId: "DGS10", units: "lin" }), false);
});
