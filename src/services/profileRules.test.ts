import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  checkReferralCode, checkUsername, isReservedName, nextUsernameChange, referrerDeadline, referrerWindow, usernameKey,
} from "./profileRules.js";

const DAY = 86_400_000;

test("usernames are 3 to 15 letters, numbers or underscores, and keep their capitals", () => {
  assert.deepEqual(checkUsername("Chidi_K"), { ok: true, value: "Chidi_K" });
  assert.deepEqual(checkUsername("  ada  "), { ok: true, value: "ada" });
  assert.equal(checkUsername("abc").ok, true);
  assert.equal(checkUsername("a".repeat(15)).ok, true);
  for (const bad of ["ab", "a".repeat(16), "chidi k", "chidi-k", "chídi", "", "   ", null, 42]) {
    assert.equal(checkUsername(bad).ok, false, String(bad));
  }
});

test("usernames can't start or end with an underscore, double one, or look like a wallet", () => {
  for (const bad of ["_chidi", "chidi_", "chi__di", "0xabc123"]) assert.equal(checkUsername(bad).ok, false, bad);
});

test("capitals don't make a different username", () => {
  assert.equal(usernameKey("Chidi"), usernameKey("chidi"));
  assert.equal(usernameKey(" CHIDI "), "chidi");
});

test("referral codes are 5 to 8 letters or numbers, stored in capitals", () => {
  assert.deepEqual(checkReferralCode("chidi"), { ok: true, value: "CHIDI" });
  assert.deepEqual(checkReferralCode("Chidi24"), { ok: true, value: "CHIDI24" });
  assert.equal(checkReferralCode("abcdefgh").ok, true);
  for (const bad of ["ada", "abcd", "abcdefghi", "chi_di", "chi di", "chidi!", "", null]) {
    assert.equal(checkReferralCode(bad).ok, false, String(bad));
  }
});

test("team-like names are blocked for usernames and codes, capitals and underscores ignored", () => {
  for (const name of ["admin", "The_Admin", "AssetOracle", "asset_oracle_news", "official1", "Support", "owner", "team"]) {
    assert.equal(isReservedName(name), true, name);
  }
  for (const name of ["chidi", "dreazy", "Dreazy", "steam", "teamwork", "ownership", "oracles", "assets"]) {
    assert.equal(isReservedName(name), false, name);
  }
  assert.equal(checkUsername("admin").ok, false);
  assert.equal(checkReferralCode("ADMIN1").ok, false);
  assert.equal(checkReferralCode("teamwork").ok, true);
});

test("the owner wallet may use a team name as its username", () => {
  assert.deepEqual(checkUsername("Admin", { allowReserved: true }), { ok: true, value: "Admin" });
  assert.equal(checkUsername("Admin").ok, false);
});

test("Chidi and Dreazy are free for anyone, as username and code (owner, 21 Dec 2026)", () => {
  assert.deepEqual(checkUsername("Dreazy"), { ok: true, value: "Dreazy" });
  assert.deepEqual(checkUsername("chidi"), { ok: true, value: "chidi" });
  assert.deepEqual(checkReferralCode("dreazy"), { ok: true, value: "DREAZY" });
  assert.deepEqual(checkReferralCode("chidi"), { ok: true, value: "CHIDI" });
});

test("a username can change once every 30 days", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  assert.equal(nextUsernameChange(null, now), null, "never changed: can change now");
  assert.equal(nextUsernameChange(new Date(now - 31 * DAY), now), null);
  assert.equal(nextUsernameChange(new Date(now - 10 * DAY), now)?.toISOString(), new Date(now + 20 * DAY).toISOString());
});

test("who referred you can be added for 7 days after joining, until the first prediction", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const joined = new Date(now - 2 * DAY);
  const open = referrerWindow({ joinedAt: joined, hasPredicted: false, now });
  assert.equal(open.open, true);
  if (open.open) assert.equal(open.until.toISOString(), new Date(joined.getTime() + 7 * DAY).toISOString());
  assert.equal(referrerWindow({ joinedAt: joined, hasPredicted: true, now }).open, false);
  assert.equal(referrerWindow({ joinedAt: new Date(now - 8 * DAY), hasPredicted: false, now }).open, false);
  assert.equal(referrerWindow({ joinedAt: null, hasPredicted: false, now }).open, true, "not set up yet: joining now");
  assert.equal(referrerDeadline(null, now).getTime(), now + 7 * DAY);
});
