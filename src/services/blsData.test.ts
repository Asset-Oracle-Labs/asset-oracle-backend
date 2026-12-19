import test from "node:test";
import assert from "node:assert/strict";
import { blsMeasureFor, blsSeriesUrls, easternToUtcMs, latestBlsMeasure, parseBlsSchedule, parseBlsSeries, referenceMonthFor } from "./blsData.js";

test("8:30am Eastern is 13:30 UTC in winter and 12:30 UTC in summer", () => {
  assert.equal(new Date(easternToUtcMs(2026, 12, 10, 8, 30)).toISOString(), "2026-12-10T13:30:00.000Z");
  assert.equal(new Date(easternToUtcMs(2026, 7, 15, 8, 30)).toISOString(), "2026-07-15T12:30:00.000Z");
});

test("the release calendar file gives each release's name and UTC time", () => {
  const ics = [
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "DTSTART;TZID=US-Eastern:20261210T083000", "SUMMARY:Consumer Price Index", "END:VEVENT",
    "BEGIN:VEVENT", "DTSTART;TZID=US-Eastern:20261204T083000", "SUMMARY:Employment Situation", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const releases = parseBlsSchedule(ics);
  assert.deepEqual(releases.map((release) => release.name), ["Employment Situation", "Consumer Price Index"]);
  assert.equal(new Date(releases[1].at).toISOString(), "2026-12-10T13:30:00.000Z");
  assert.deepEqual(referenceMonthFor(releases[1].at), { year: 2026, month: 11 });
  assert.deepEqual(referenceMonthFor(Date.UTC(2027, 0, 10)), { year: 2026, month: 12 });
});

const reply = {
  status: "REQUEST_SUCCEEDED",
  Results: { series: [{ seriesID: "CUUR0000SA0", data: [
    { year: "2026", period: "M10", value: "330.0" },
    { year: "2026", period: "M09", value: "329.0" },
    { year: "2025", period: "M10", value: "320.0" },
    { year: "2025", period: "M13", value: "318.0" },
  ] }] },
};

test("measures are worked out for the market's month, and missing months give no value", () => {
  const points = parseBlsSeries(reply, "CUUR0000SA0");
  assert.equal(points.length, 3, "annual average M13 skipped");
  assert.equal(blsMeasureFor(points, "yoy_percent", 2026, 10)?.value, 3.1);
  assert.equal(blsMeasureFor(points, "mom_percent", 2026, 10)?.value, 0.3);
  assert.equal(blsMeasureFor(points, "monthly_change", 2026, 10)?.value, 1);
  assert.equal(blsMeasureFor(points, "level", 2026, 11), null, "November not published yet");
  assert.deepEqual(latestBlsMeasure(points, "yoy_percent"), { year: 2026, month: 10, value: 3.1 });
  assert.throws(() => parseBlsSeries({ status: "REQUEST_NOT_PROCESSED" }, "X"), /not return a successful/);
});

test("without a key BLS is read through version 1; with one through version 2, and the key is never shown", () => {
  const plain = blsSeriesUrls("CUUR0000SA0", null);
  assert.equal(plain.request.toString(), "https://api.bls.gov/publicAPI/v1/timeseries/data/CUUR0000SA0");
  assert.equal(plain.shown, plain.request.toString());
  const keyed = blsSeriesUrls("CUUR0000SA0", "secret-key");
  assert.equal(keyed.request.toString(), "https://api.bls.gov/publicAPI/v2/timeseries/data/CUUR0000SA0?registrationkey=secret-key");
  assert.equal(keyed.shown.includes("secret-key"), false);
  assert.throws(() => blsSeriesUrls("bad id", null), /Invalid BLS series ID/);
});

test("a refused BLS reply says what BLS said", () => {
  assert.throws(
    () => parseBlsSeries({ status: "REQUEST_NOT_PROCESSED", message: ["Daily threshold for total number of requests allocated has been reached."] }, "CUUR0000SA0"),
    /BLS did not return a successful result: Daily threshold/,
  );
  assert.throws(() => parseBlsSeries({ status: "REQUEST_NOT_PROCESSED" }, "CUUR0000SA0"), /^Error: BLS did not return a successful result\.$/);
});
