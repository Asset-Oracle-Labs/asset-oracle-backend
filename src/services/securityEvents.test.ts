import { strict as assert } from "node:assert";
import test from "node:test";
const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { classifyResponse, hashIp, hourOf, isProbePath, isSpike, storedPath, windowTotals } = await import("./securityEvents.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

test("security events: a scanner's usual targets are marked as probes, real pages aren't", () => {
  for (const path of ["/.env", "/api/.env", "/.git/config", "/wp-admin/", "/wp-login.php", "/xmlrpc.php", "/phpmyadmin/index.php",
    "/vendor/phpunit/src/Util/PHP/eval-stdin.php", "/config.json", "/backup.sql", "/actuator/health", "/../../etc/passwd", "/cgi-bin/luci"]) {
    assert.equal(isProbePath(path), true, path);
  }
  for (const path of ["/api/markets/12", "/api/markets/public", "/mcp", "/v1/markets", "/api/health", "/s/abc123"]) {
    assert.equal(isProbePath(path), false, path);
  }
});

test("security events: stored paths drop the query and are cut short, and unknown deep paths keep two parts", () => {
  assert.equal(storedPath("/.env?x=1", true), "/.env");
  assert.equal(storedPath("/api/nothing/here/123?y=2", false), "/api/nothing");
  assert.equal(storedPath(`/${"a".repeat(200)}`, true).length, 80);
});

test("security events: only the four kinds are counted", () => {
  assert.equal(classifyResponse({ status: 404, path: "/.env", unmatched: true }), "unknown_path");
  assert.equal(classifyResponse({ status: 404, path: "/api/markets/999", unmatched: false }), null, "a route's own not-found");
  assert.equal(classifyResponse({ status: 429, path: "/api/markets/auth/nonce", unmatched: false }), "rate_limited");
  assert.equal(classifyResponse({ status: 403, path: "/api/markets/admin/security/session", unmatched: false }), "owner_denied");
  assert.equal(classifyResponse({ status: 401, path: "/api/owner/database/backups", unmatched: false }), "owner_denied");
  assert.equal(classifyResponse({ status: 401, path: "/api/markets/auth/session", unmatched: false }), "bad_signature");
  assert.equal(classifyResponse({ status: 401, path: "/api/profiles/me", unmatched: false }), null);
  assert.equal(classifyResponse({ status: 200, path: "/api/markets/admin/security/session", unmatched: false }), null);
});

test("security events: addresses are kept only as a keyed hash", () => {
  const env = { SECURITY_EVENTS_IP_SALT: "test-salt" } as NodeJS.ProcessEnv;
  const hash = hashIp("203.0.113.7", env);
  assert.match(hash, /^[0-9a-f]{16}$/);
  assert.equal(hashIp("203.0.113.7", env), hash);
  assert.notEqual(hashIp("203.0.113.8", env), hash);
  assert.notEqual(hashIp("203.0.113.7", { SECURITY_EVENTS_IP_SALT: "other" } as NodeJS.ProcessEnv), hash);
  assert.ok(!hash.includes("203"));
});

test("security events: counts are kept by the UTC hour", () => {
  assert.equal(hourOf(Date.parse("2026-12-23T08:59:59.999Z")), "2026-12-23T08:00:00.000Z");
});

test("security events: window totals add up by kind and count probes", () => {
  const totals = windowTotals([
    { kind: "unknown_path", probe: true, count: 150 }, { kind: "unknown_path", probe: false, count: 20 },
    { kind: "rate_limited", probe: false, count: 30 }, { kind: "something_else", probe: false, count: 99 },
  ], 12);
  assert.deepEqual(totals, { total: 200, probes: 150, addresses: 12, byKind: { unknown_path: 170, rate_limited: 30, owner_denied: 0, bad_signature: 0 } });
});

test("security events: an alert needs at least 200 in the hour and five times the usual", () => {
  assert.equal(isSpike(150, 0), false, "too few");
  assert.equal(isSpike(250, 24 * 10), true, "25 times the usual 10 an hour");
  assert.equal(isSpike(250, 24 * 80), false, "about three times the usual");
});
