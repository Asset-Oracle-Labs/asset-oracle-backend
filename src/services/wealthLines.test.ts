import { strict as assert } from "node:assert";
import test from "node:test";
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { lagosWeekStart, nextWeek, wealthSettingWeek, wealthWeekLocked } = await import("./wealthLines.js");

// 28 Dec 2026 is a Monday. Times are UTC; Lagos is an hour ahead.
const SUNDAY_NOON = Date.parse("2026-12-27T11:00:00Z");
const MONDAY_EARLY = Date.parse("2026-12-28T05:00:00Z");
const TUESDAY = Date.parse("2026-12-29T10:00:00Z");

test("the admin sets next week's lines from Tuesday to Sunday", () => {
  assert.equal(wealthSettingWeek(SUNDAY_NOON, false), "2026-12-28");
  assert.equal(wealthSettingWeek(TUESDAY, false), "2027-01-04");
  assert.equal(wealthSettingWeek(TUESDAY, true), "2027-01-04");
});

test("on Monday it is this week until its markets are made, then next week", () => {
  assert.equal(wealthSettingWeek(MONDAY_EARLY, false), "2026-12-28");
  assert.equal(wealthSettingWeek(MONDAY_EARLY, true), "2027-01-04");
});

test("Save locks once any line for the week is saved", () => {
  assert.equal(wealthWeekLocked([{ lineBillions: null }, { lineBillions: null }]), false);
  assert.equal(wealthWeekLocked([{ lineBillions: null }, { lineBillions: 412.5 }]), true);
});

test("week helpers", () => {
  assert.equal(nextWeek("2026-12-28"), "2027-01-04");
  assert.equal(lagosWeekStart("2026-12-28").toISOString(), "2026-12-27T23:00:00.000Z");
});
