import { strict as assert } from "node:assert";
import test from "node:test";
import { checkReleaseSubmission } from "./releaseSubmissionRules.js";
import { mergeReleaseCalendars, isOfficialSource } from "./officialReleaseCalendar.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const nbs = {
  event: "NBS CPI release",
  at: "2026-12-15T07:00:00Z",
  period: "November 2026",
  source: "https://nigerianstat.gov.ng/elibrary/read/1241",
};

test("a Regional creator's NBS date: accepted, observation date is the release day", () => {
  const result = checkReleaseSubmission(nbs, { isOwner: false, now: NOW });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.entry.observationDate, "2026-12-15");
    assert.equal(result.entry.at, "2026-12-15T07:00:00.000Z");
  }
});

test("the link must be on the publisher's official site", () => {
  assert.equal(checkReleaseSubmission({ ...nbs, source: "https://tradingeconomics.com/nigeria/inflation-cpi" }, { isOwner: false, now: NOW }).ok, false);
  assert.equal(checkReleaseSubmission({ ...nbs, source: "https://nigerianstat.gov.ng.evil.com/x" }, { isOwner: false, now: NOW }).ok, false);
  assert.equal(checkReleaseSubmission({ ...nbs, source: "http://nigerianstat.gov.ng/x" }, { isOwner: false, now: NOW }).ok, false);
  assert.equal(isOfficialSource("CBN MPC decision", "https://www.cbn.gov.ng/Out/2026/notice.pdf"), true);
});

test("Regional creators cannot submit US events; the owner can, with an observation date", () => {
  const fomc = { event: "FOMC rate decision", at: "2027-01-27T19:00:00Z", period: "January 2027", source: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm" };
  assert.equal(checkReleaseSubmission(fomc, { isOwner: false, now: NOW }).ok, false);
  assert.equal(checkReleaseSubmission(fomc, { isOwner: true, now: NOW }).ok, false); // missing observation date
  assert.equal(checkReleaseSubmission({ ...fomc, observationDate: "2027-01-28" }, { isOwner: true, now: NOW }).ok, true);
});

test("too soon, too far, unknown events and bad periods are refused", () => {
  assert.equal(checkReleaseSubmission({ ...nbs, at: "2026-12-01T13:00:00Z" }, { isOwner: false, now: NOW }).ok, false);
  assert.equal(checkReleaseSubmission({ ...nbs, at: "2027-06-15T07:00:00Z" }, { isOwner: false, now: NOW }).ok, false);
  assert.equal(checkReleaseSubmission({ ...nbs, event: "Made-up release" }, { isOwner: false, now: NOW }).ok, false);
  assert.equal(checkReleaseSubmission({ ...nbs, period: "x" }, { isOwner: false, now: NOW }).ok, false);
});

test("merging the file and approved dates keeps one copy of each event and time, in order", () => {
  const a = { event: "NBS CPI release", at: Date.parse("2026-12-15T07:00:00Z"), period: "November 2026", observationDate: "2026-12-15", source: "https://nigerianstat.gov.ng/a" };
  const b = { ...a, source: "https://nigerianstat.gov.ng/b" };
  const c = { ...a, event: "KNBS CPI release", at: Date.parse("2026-12-31T07:00:00Z"), source: "https://www.knbs.or.ke/x" };
  const merged = mergeReleaseCalendars([c, a], [b]);
  assert.deepEqual(merged.map((entry) => entry.source), ["https://nigerianstat.gov.ng/a", "https://www.knbs.or.ke/x"]);
});
