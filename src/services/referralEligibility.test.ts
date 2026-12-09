import assert from "node:assert/strict";
import { test } from "node:test";
process.env.DATABASE_URL ??= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const fiveValidators = [
  "0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000a2",
  "0x00000000000000000000000000000000000000a3", "0x00000000000000000000000000000000000000a4",
  "0x00000000000000000000000000000000000000a5",
];
process.env.VERIFY_VALIDATOR_ADDRESSES = fiveValidators.join(",");
const { referralExclusion } = await import("./referralEligibility.js");

test("owner, validators and market creators are excluded from referrals; normal wallets are not", () => {
  const owner = "0x1111111111111111111111111111111111111111";
  const creator = "0x2222222222222222222222222222222222222222";
  process.env.ADMIN_WALLET_ADDRESS = owner;
  process.env.MARKET_CREATOR_WALLET_ADDRESSES = creator;
  assert.match(referralExclusion(owner) ?? "", /owner/);
  assert.match(referralExclusion(creator) ?? "", /Market creator/);
  assert.match(referralExclusion(fiveValidators[0]) ?? "", /Validator/);
  assert.equal(referralExclusion("0x3333333333333333333333333333333333333333"), null);
});

test("Support admin wallets are team wallets: no referrals and no points", async () => {
  const { isTeamWallet } = await import("./referralEligibility.js");
  const support = "0x4444444444444444444444444444444444444444";
  process.env.REGIONAL_CREATOR_WALLET_ADDRESSES = support;
  process.env.ADMIN_WALLET_ADDRESS = "0x1111111111111111111111111111111111111111";
  assert.match(referralExclusion(support) ?? "", /Support admin/);
  assert.equal(isTeamWallet(support), true);
  assert.equal(isTeamWallet("0x1111111111111111111111111111111111111111"), true);
  assert.equal(isTeamWallet(fiveValidators[0]), true);
  assert.equal(isTeamWallet("0x3333333333333333333333333333333333333333"), false);
  delete process.env.REGIONAL_CREATOR_WALLET_ADDRESSES;
});

test("anyone who has voted as a validator on-chain is a team wallet, even if not in the settings", async () => {
  const { isTeamWallet, addKnownValidatorForTest } = await import("./referralEligibility.js");
  const former = "0x5555555555555555555555555555555555555555";
  assert.equal(isTeamWallet(former), false);
  addKnownValidatorForTest(former);
  assert.equal(isTeamWallet(former), true);
  assert.match(referralExclusion(former) ?? "", /Validator/);
});
