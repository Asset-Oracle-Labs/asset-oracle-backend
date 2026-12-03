import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { blockedCountries, countryBlocked, effectiveSettings, lagosDayStart, planLimitChange, stakeAllowed } = await import("./responsiblePlay.js");

const NOW = Date.UTC(2026, 11, 3, 12);
const none = { daily_limit: null, pending_limit: null, pending_limit_set: false, pending_from: null, cool_off_until: null, excluded_until: null };

test("stricter limits work at once; looser ones wait 24 hours", () => {
  assert.equal(planLimitChange(null, 50), "now");
  assert.equal(planLimitChange(100, 50), "now");
  assert.equal(planLimitChange(50, 100), "later");
  assert.equal(planLimitChange(50, null), "later");
  assert.equal(planLimitChange(50, 50), "same");
});

test("a waiting raise takes effect only when its time comes; breaks show only while running", () => {
  const waiting = { ...none, daily_limit: "50", pending_limit: "100", pending_limit_set: true, pending_from: new Date(NOW + 3_600_000) };
  assert.deepEqual(effectiveSettings(waiting, NOW).dailyLimit, 50);
  assert.deepEqual(effectiveSettings(waiting, NOW).pendingLimit, { value: 100, from: new Date(NOW + 3_600_000).toISOString() });
  assert.equal(effectiveSettings(waiting, NOW + 2 * 3_600_000).dailyLimit, 100);
  const removal = { ...none, daily_limit: "50", pending_limit: null, pending_limit_set: true, pending_from: new Date(NOW - 1) };
  assert.equal(effectiveSettings(removal, NOW).dailyLimit, null);
  const ended = { ...none, cool_off_until: new Date(NOW - 1), excluded_until: new Date(NOW + 1000) };
  assert.equal(effectiveSettings(ended, NOW).coolOffUntil, null);
  assert.equal(effectiveSettings(ended, NOW).excludedUntil, new Date(NOW + 1000).toISOString());
  assert.deepEqual(effectiveSettings(undefined, NOW), { dailyLimit: null, pendingLimit: null, coolOffUntil: null, excludedUntil: null });
});

test("stake check: breaks first, then the daily limit", () => {
  const base = { dailyLimit: null, pendingLimit: null, coolOffUntil: null, excludedUntil: null };
  assert.deepEqual(stakeAllowed(base, 10, 5), { ok: true, remaining: null });
  assert.deepEqual(stakeAllowed({ ...base, dailyLimit: 20 }, 10, 5), { ok: true, remaining: 10 });
  assert.deepEqual(stakeAllowed({ ...base, dailyLimit: 20 }, 10, 15), { ok: false, reason: "limit", remaining: 10 });
  assert.deepEqual(stakeAllowed({ ...base, dailyLimit: 20 }, 25), { ok: false, reason: "limit", remaining: 0 });
  assert.equal(stakeAllowed({ ...base, coolOffUntil: "2026-12-04T00:00:00.000Z" }, 0).ok, false);
  const excluded = stakeAllowed({ ...base, dailyLimit: 100, excludedUntil: "2027-06-01T00:00:00.000Z" }, 0);
  assert.deepEqual(excluded, { ok: false, reason: "excluded", until: "2027-06-01T00:00:00.000Z" });
});

test("the day starts at midnight Lagos time", () => {
  assert.equal(lagosDayStart(Date.UTC(2026, 11, 3, 12)), Date.UTC(2026, 11, 2, 23));
  assert.equal(lagosDayStart(Date.UTC(2026, 11, 3, 23, 30)), Date.UTC(2026, 11, 3, 23));
});

test("country blocking reads ISO codes and never blocks an unknown country", () => {
  const blocked = blockedCountries({ BLOCKED_COUNTRIES: "us, fr ,XX1,," });
  assert.deepEqual([...blocked], ["US", "FR"]);
  assert.equal(countryBlocked("us", blocked), true);
  assert.equal(countryBlocked("NG", blocked), false);
  assert.equal(countryBlocked(undefined, blocked), false);
  assert.equal(countryBlocked("T1", blocked), false);
  assert.equal(blockedCountries({}).size, 0);
});
