import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { checkAnnouncement } = await import("./announcements.js");

test("announcements need a short title and at most 400 characters of text", () => {
  assert.deepEqual(checkAnnouncement("  New   Weather markets ", " Live now. "), { ok: true, title: "New Weather markets", body: "Live now." });
  assert.equal(checkAnnouncement("Hi", "").ok, false);
  assert.equal(checkAnnouncement("x".repeat(81), "").ok, false);
  assert.equal(checkAnnouncement("Maintenance", "y".repeat(401)).ok, false);
});
