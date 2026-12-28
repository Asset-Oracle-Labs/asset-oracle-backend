import test from "node:test";
import assert from "node:assert/strict";
import { parseFredFeedObservations } from "./dataFeedReaders.js";
import { ALL_DATA_FEEDS, feedsForNetwork } from "./dataFeedCatalog.js";

test("FRED feed observations: dated to FRED's own date, holiday blanks skipped, newest first", () => {
  const data = { observations: [
    { date: "2026-12-25", value: "." },
    { date: "2026-12-24", value: "4.92" },
    { date: "2026-12-23", value: "4.95" },
  ] };
  assert.deepEqual(parseFredFeedObservations(data, { seriesId: "DGS10" }), [
    { value: 4.92, date: "2026-12-24" },
    { value: 4.95, date: "2026-12-23" },
  ]);
  assert.deepEqual(parseFredFeedObservations({ observations: [{ date: "2026-12-25", value: "." }] }, { seriesId: "DGS10" }), []);
  assert.deepEqual(parseFredFeedObservations(null, { seriesId: "DGS10" }), []);
});

test("FRED feed observations: percent changes to one decimal as published; changes and gaps may be negative", () => {
  assert.deepEqual(parseFredFeedObservations({ observations: [{ date: "2026-11-01", value: "2.71879" }] }, { seriesId: "CPIAUCNS", units: "pc1" }),
    [{ value: 2.7, date: "2026-11-01" }]);
  assert.deepEqual(parseFredFeedObservations({ observations: [{ date: "2026-11-01", value: "-0.0612" }] }, { seriesId: "PPIFIS", units: "pch" }),
    [{ value: -0.1, date: "2026-11-01" }]);
  assert.deepEqual(parseFredFeedObservations({ observations: [{ date: "2026-11-01", value: "-6" }] }, { seriesId: "PAYEMS", units: "chg" }),
    [{ value: -6, date: "2026-11-01" }]);
  assert.deepEqual(parseFredFeedObservations({ observations: [{ date: "2026-12-24", value: "-0.12" }] }, { seriesId: "T10Y2Y" }),
    [{ value: -0.12, date: "2026-12-24" }]);
  // A plain level of zero or below is not a usable reading.
  assert.deepEqual(parseFredFeedObservations({ observations: [{ date: "2026-12-24", value: "0" }] }, { seriesId: "DGS10" }), []);
});

test("catalog: the new feeds are on both networks, IDs stay unique, and FRED feeds use their own reader", () => {
  for (const network of ["testnet", "mainnet"] as const) {
    const feeds = feedsForNetwork(ALL_DATA_FEEDS, network);
    assert.equal(new Set(feeds.map((feed) => feed.id)).size, feeds.length, `${network}: unique ids`);
    for (const id of ["us-sofr", "us-10y-minus-2y-treasury-spread", "us-initial-jobless-claims", "us-job-openings"]) {
      assert.ok(feeds.some((feed) => feed.id === id), `${network}: ${id}`);
    }
  }
  assert.ok(ALL_DATA_FEEDS.filter((feed) => feed.sourceId === "fred").every((feed) => feed.reader === "fred"));
  assert.ok(!ALL_DATA_FEEDS.some((feed) => /defillama/i.test(feed.name)), "no feed name names its source");
});
