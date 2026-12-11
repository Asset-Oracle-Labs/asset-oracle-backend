import assert from "node:assert/strict";
import { after, test } from "node:test";

const OWNER = "0x1111111111111111111111111111111111111111";
const CREATOR = "0x2222222222222222222222222222222222222222";
const SUPPORT = "0x3333333333333333333333333333333333333333";
const USER = "0x4444444444444444444444444444444444444444";

const saved = {
  owner: process.env.ADMIN_WALLET_ADDRESS,
  creators: process.env.MARKET_CREATOR_WALLET_ADDRESSES,
  support: process.env.REGIONAL_CREATOR_WALLET_ADDRESSES,
};
process.env.DATABASE_URL ??= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
process.env.ADMIN_WALLET_ADDRESS = OWNER;
process.env.MARKET_CREATOR_WALLET_ADDRESSES = CREATOR;
process.env.REGIONAL_CREATOR_WALLET_ADDRESSES = SUPPORT;
const {
  assertPasskeyNotNeeded, passkeyRecoveryUntil, passkeyRoleFor, passkeyRoles, PasskeyRequiredError, PASSKEY_REQUIRED_CODE,
} = await import("./adminPasskeyPolicy.js");

after(() => {
  for (const [key, value] of [["ADMIN_WALLET_ADDRESS", saved.owner], ["MARKET_CREATOR_WALLET_ADDRESSES", saved.creators], ["REGIONAL_CREATOR_WALLET_ADDRESSES", saved.support]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("only the owner needs a passkey by default", () => {
  assert.deepEqual([...passkeyRoles({})], ["OWNER"]);
  assert.equal(passkeyRoleFor(OWNER, {}), "OWNER");
  assert.equal(passkeyRoleFor(OWNER.toUpperCase().replace("0X", "0x"), {}), "OWNER");
  assert.equal(passkeyRoleFor(CREATOR, {}), null);
  assert.equal(passkeyRoleFor(SUPPORT, {}), null);
  assert.equal(passkeyRoleFor(USER, {}), null);
  assert.equal(passkeyRoleFor("not-an-address", {}), null);
});

test("market creator and Support admin wallets can be switched on later", () => {
  const env = { ADMIN_PASSKEY_ROLES: "owner, market_creator, regional_creator" };
  assert.deepEqual([...passkeyRoles(env)].sort(), ["MARKET_CREATOR", "OWNER", "SUPPORT"]);
  assert.equal(passkeyRoleFor(OWNER, env), "OWNER");
  assert.equal(passkeyRoleFor(CREATOR, env), "MARKET_CREATOR");
  assert.equal(passkeyRoleFor(SUPPORT, env), "SUPPORT");
  assert.equal(passkeyRoleFor(USER, env), null);
  // The owner counts as a market creator too, but is only ever checked as the owner.
  assert.equal(passkeyRoleFor(OWNER, { ADMIN_PASSKEY_ROLES: "MARKET_CREATOR" }), null);
  assert.deepEqual([...passkeyRoles({ ADMIN_PASSKEY_ROLES: "none" })], []);
  assert.equal(passkeyRoleFor(OWNER, { ADMIN_PASSKEY_ROLES: "none" }), null);
});

test("the recovery window opens only for a time within the next 24 hours", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  assert.equal(passkeyRecoveryUntil({}, now), null);
  assert.equal(passkeyRecoveryUntil({ ADMIN_PASSKEY_RECOVERY_UNTIL: "soon" }, now), null);
  assert.equal(passkeyRecoveryUntil({ ADMIN_PASSKEY_RECOVERY_UNTIL: "2026-12-11T11:59:00Z" }, now), null);
  assert.equal(passkeyRecoveryUntil({ ADMIN_PASSKEY_RECOVERY_UNTIL: "2026-12-12T12:01:00Z" }, now), null);
  assert.equal(passkeyRecoveryUntil({ ADMIN_PASSKEY_RECOVERY_UNTIL: "2026-12-11T20:00:00Z" }, now)?.toISOString(), "2026-12-11T20:00:00.000Z");
});

test("a covered wallet with a passkey must pass the check; others never need it", async () => {
  const counts = new Map<string, number>([[OWNER, 2], [CREATOR, 1]]);
  const count = async (address: string) => counts.get(address) ?? 0;
  await assert.rejects(assertPasskeyNotNeeded(OWNER, count, {}), (error: unknown) => {
    assert.ok(error instanceof PasskeyRequiredError);
    assert.equal(error.status, 403);
    assert.equal(error.code, PASSKEY_REQUIRED_CODE);
    return true;
  });
  // Not covered by default, so its passkey is never asked for.
  await assertPasskeyNotNeeded(CREATOR, count, {});
  await assertPasskeyNotNeeded(USER, count, {});
  // Before the first passkey is added, nothing is asked: the owner can't be locked out by switching this on.
  counts.set(OWNER, 0);
  await assertPasskeyNotNeeded(OWNER, count, {});
});
