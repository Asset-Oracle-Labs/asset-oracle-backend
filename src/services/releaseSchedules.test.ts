import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { describeSchedule, expandSchedule } = await import("./releaseSchedules.js");
const { checkReleaseSchedule } = await import("./releaseSubmissionRules.js");

const weekly = { event: "CBN external reserves (weekly)", kind: "WEEKLY" as const, weekday: 5, monthDay: null, timeLagos: "17:00", source: "https://www.cbn.gov.ng/rates/ExtReserves.html", note: null };

test("a weekly schedule makes one release each Friday at 17:00 Lagos (16:00 UTC)", () => {
  const from = Date.UTC(2026, 11, 3); // Thursday 3 December 2026
  const releases = expandSchedule(weekly, from, from + 15 * 86_400_000);
  assert.deepEqual(releases.map((r) => new Date(r.at).toISOString()), ["2026-12-04T16:00:00.000Z", "2026-12-11T16:00:00.000Z", "2026-12-18T16:00:00.000Z"]);
  assert.equal(releases[0].period, "week ending 4 December 2026");
  assert.equal(releases[0].observationDate, "2026-12-04");
  assert.equal(describeSchedule(weekly), "Every Friday at 17:00 Lagos time");
});

test("a monthly schedule falls on its day of the month; an early-morning Lagos time is the evening before in UTC", () => {
  const monthly = { ...weekly, event: "EPRA fuel price review (Kenya)", kind: "MONTHLY" as const, weekday: null, monthDay: 14, timeLagos: "00:30" };
  const releases = expandSchedule(monthly, Date.UTC(2026, 11, 1), Date.UTC(2027, 1, 1));
  assert.deepEqual(releases.map((r) => new Date(r.at).toISOString()), ["2026-12-13T23:30:00.000Z", "2027-01-13T23:30:00.000Z"]);
  assert.equal(releases[0].observationDate, "2026-12-14");
  assert.equal(releases[0].period, "December 2026");
});

test("schedules are checked: event, rhythm, time and the publisher's own site", () => {
  const base = { event: "CBN external reserves (weekly)", kind: "WEEKLY", weekday: 5, timeLagos: "17:00", source: "https://www.cbn.gov.ng/rates/ExtReserves.html" };
  assert.equal(checkReleaseSchedule(base, { isOwner: false }).ok, true);
  assert.match((checkReleaseSchedule({ ...base, source: "https://example.com/x" }, { isOwner: false }) as { error: string }).error, /publisher's own site/);
  assert.match((checkReleaseSchedule({ ...base, kind: "MONTHLY", monthDay: 31 }, { isOwner: false }) as { error: string }).error, /1 to 28/);
  assert.match((checkReleaseSchedule({ ...base, timeLagos: "25:00" }, { isOwner: false }) as { error: string }).error, /HH:MM/);
  assert.match((checkReleaseSchedule({ ...base, event: "FOMC rate decision" }, { isOwner: true }) as { error: string }).error, /one by one/);
});
