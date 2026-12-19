import { strict as assert } from "node:assert";
import { after, before, test } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:5432/test";
const { activeValidatorAddresses, getHumanValidatorNumber, getWalletRoleDetails, isAdminWallet, isMarketCreatorWallet, isViewOnlyWallet } = await import("./adminAuth.js");
if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

const originalAdmin = process.env.ADMIN_WALLET_ADDRESS;
const originalCreators = process.env.MARKET_CREATOR_WALLET_ADDRESSES;

const admin = "0x0000000000000000000000000000000000000001";
const creatorOne = "0x0000000000000000000000000000000000000002";
const creatorTwo = "0x0000000000000000000000000000000000000003";
const outsider = "0x0000000000000000000000000000000000000004";

before(() => {
  process.env.ADMIN_WALLET_ADDRESS = admin;
  process.env.MARKET_CREATOR_WALLET_ADDRESSES = `${creatorOne},${creatorTwo}`;
});

after(() => {
  if (originalAdmin === undefined) delete process.env.ADMIN_WALLET_ADDRESS;
  else process.env.ADMIN_WALLET_ADDRESS = originalAdmin;
  if (originalCreators === undefined) delete process.env.MARKET_CREATOR_WALLET_ADDRESSES;
  else process.env.MARKET_CREATOR_WALLET_ADDRESSES = originalCreators;
});

test("the admin can review generated candidates and approve proposals", () => {
  assert.equal(isAdminWallet(admin), true);
  assert.equal(isMarketCreatorWallet(admin), true);
  assert.equal(getWalletRoleDetails(admin).permissions.approveOrRejectProposals, true);
});

test("the first configured market creator can review and approve proposals", () => {
  assert.equal(isAdminWallet(creatorOne), false);
  assert.equal(isMarketCreatorWallet(creatorOne), true);
  assert.equal(getWalletRoleDetails(creatorOne).role, "MARKET_CREATOR");
  assert.equal(getWalletRoleDetails(creatorOne).permissions.reviewAllProposals, true);
  assert.equal(getWalletRoleDetails(creatorOne).permissions.approveOrRejectProposals, true);
});

test("the second configured market creator can review and approve proposals independently", () => {
  assert.equal(isAdminWallet(creatorTwo), false);
  assert.equal(isMarketCreatorWallet(creatorTwo), true);
  assert.equal(getWalletRoleDetails(creatorTwo).role, "MARKET_CREATOR");
  assert.equal(getWalletRoleDetails(creatorTwo).permissions.reviewAllProposals, true);
  assert.equal(getWalletRoleDetails(creatorTwo).permissions.approveOrRejectProposals, true);
});

test("wallets outside the admin and market creator allowlists cannot review or approve", () => {
  assert.equal(isAdminWallet(outsider), false);
  assert.equal(isMarketCreatorWallet(outsider), false);
  assert.equal(getWalletRoleDetails(outsider).permissions.reviewAllProposals, false);
  assert.equal(getWalletRoleDetails(outsider).permissions.approveOrRejectProposals, false);
});

const five = ["0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000a2",
  "0x00000000000000000000000000000000000000a3", "0x00000000000000000000000000000000000000a4",
  "0x00000000000000000000000000000000000000a5"];

test("without exactly five Verify validators, no wallet receives validator access", () => {
  const env = { VERIFY_VALIDATOR_ADDRESSES: five.slice(0, 4).join(",") } as NodeJS.ProcessEnv;
  assert.equal(activeValidatorAddresses(env).length, 0);
  assert.equal(getHumanValidatorNumber(five[0], env), null);
});

test("with five Verify validators, they replace the old three as validators 1 to 5", () => {
  const env = { VERIFY_VALIDATOR_ADDRESSES: five.join(",") } as NodeJS.ProcessEnv;
  assert.equal(activeValidatorAddresses(env).length, 5);
  assert.equal(getHumanValidatorNumber(five[0], env), 1);
  assert.equal(getHumanValidatorNumber(five[4], env), 5);
});

test("a Verify validator gets a numbered validator role", () => {
  const saved = process.env.VERIFY_VALIDATOR_ADDRESSES;
  process.env.VERIFY_VALIDATOR_ADDRESSES = five.join(",");
  try {
    assert.equal(getWalletRoleDetails(five[3]).role, "VALIDATOR_4");
    assert.equal(getWalletRoleDetails(five[3]).humanValidator, true);
  } finally {
    if (saved === undefined) delete process.env.VERIFY_VALIDATOR_ADDRESSES;
    else process.env.VERIFY_VALIDATOR_ADDRESSES = saved;
  }
});

test("Support admin wallets open their page but cannot propose free Regional markets", () => {
  const original = process.env.REGIONAL_CREATOR_WALLET_ADDRESSES;
  const support = "0x00000000000000000000000000000000000000a5";
  process.env.REGIONAL_CREATOR_WALLET_ADDRESSES = support;
  try {
    const details = getWalletRoleDetails(support);
    assert.equal(details.role, "REGIONAL_CREATOR");
    assert.equal(details.permissions.createRegionalProposal, false);
    assert.equal(details.permissions.createMarketProposal, false);
    assert.equal(details.permissions.approveOrRejectProposals, false);
    assert.equal(details.permissions.reviewAllProposals, false);
  } finally {
    if (original === undefined) delete process.env.REGIONAL_CREATOR_WALLET_ADDRESSES;
    else process.env.REGIONAL_CREATOR_WALLET_ADDRESSES = original;
  }
});

test("the Support admin wallet is view-only on markets; the owner and other wallets are not", async () => {
  const original = process.env.REGIONAL_CREATOR_WALLET_ADDRESSES;
  const support = "0x00000000000000000000000000000000000000a5";
  process.env.REGIONAL_CREATOR_WALLET_ADDRESSES = `${support},${admin}`;
  try {
    assert.equal(isViewOnlyWallet(support), true);
    assert.equal(isViewOnlyWallet(support.toUpperCase().replace("0X", "0x")), true);
    assert.equal(isViewOnlyWallet(admin), false, "the owner keeps its own rules even if listed");
    assert.equal(isViewOnlyWallet(creatorOne), false);
    assert.equal(isViewOnlyWallet(outsider), false);
    assert.equal(isViewOnlyWallet("not-an-address"), false);
  } finally {
    if (original === undefined) delete process.env.REGIONAL_CREATOR_WALLET_ADDRESSES;
    else process.env.REGIONAL_CREATOR_WALLET_ADDRESSES = original;
  }
  const { readFileSync } = await import("node:fs");
  const play = readFileSync(new URL("../routes/responsiblePlay.ts", import.meta.url), "utf8");
  assert.match(play, /isViewOnlyWallet\(parsed\.data\.address\)\) return res\.json\(\{ allowed: false \}\)/);
  const engagement = readFileSync(new URL("../routes/engagement.ts", import.meta.url), "utf8");
  assert.equal(engagement.match(/if \(isViewOnlyWallet\(wallet\)\) return res\.status\(403\)/g)?.length, 2);
});
