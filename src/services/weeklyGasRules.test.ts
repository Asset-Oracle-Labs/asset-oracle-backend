import test from "node:test";
import assert from "node:assert/strict";
import { parseEther, parseUnits } from "viem";
import {
  GAS_OWNER_WALLET, GAS_TOPUP_WALLET, chainBotWallet, gasOwnerWallet, expectedTopUpWallet, lagosSaturday, weeklyAmount, weeklyGasOn, weeklyRecipients,
} from "./weeklyGasRules.js";

const KEY = `0x${"0".repeat(63)}1`; // the well-known test key 1, never funded
const KEY_ADDRESS = "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf";

test("weekly amounts: the owner's per-chain amounts, changeable, never above 100 times the default", () => {
  assert.equal(weeklyAmount(42421, 18, {}), parseEther("0.1"));
  assert.equal(weeklyAmount(42420, 18, {}), parseEther("0.01"));
  assert.equal(weeklyAmount(56, 18, {}), parseEther("0.0001"));
  assert.equal(weeklyAmount(8453, 18, {}), parseEther("0.00001"));
  assert.equal(weeklyAmount(137, 18, {}), 0n); // a chain with no amount gets nothing
  assert.equal(weeklyAmount(56, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"56": "0.0002"}' }), parseEther("0.0002"));
  assert.equal(weeklyAmount(56, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"56": 0}' }), 0n);
  assert.equal(weeklyAmount(56, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"56": "1"}' }), 0n); // over 100 x 0.0001
  assert.equal(weeklyAmount(8453, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"56": "0.0002"}' }), parseEther("0.00001"));
  assert.equal(weeklyAmount(56, 18, { GAS_WEEKLY_AMOUNTS_JSON: "not json" }), parseEther("0.0001"));
  assert.equal(weeklyAmount(56, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"56": "-1"}' }), 0n);
  assert.equal(weeklyAmount(137, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"137": "0.001"}' }), parseEther("0.001"));
  assert.equal(weeklyAmount(137, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"137": "0.5"}' }), 0n);
  assert.equal(weeklyAmount(42420, 6, {}), parseUnits("0.01", 6));
});

test("weekly gas is on unless switched off, and only the owner's top-up wallet may send", () => {
  assert.equal(weeklyGasOn({}), true);
  assert.equal(weeklyGasOn({ GAS_WEEKLY_ENABLED: "false" }), false);
  assert.equal(weeklyGasOn({ GAS_WEEKLY_ENABLED: "true" }), true);
  assert.equal(expectedTopUpWallet({}), GAS_TOPUP_WALLET);
  assert.equal(expectedTopUpWallet({ GAS_TOPUP_WALLET_ADDRESS: KEY_ADDRESS }), KEY_ADDRESS.toLowerCase());
  assert.equal(expectedTopUpWallet({ GAS_TOPUP_WALLET_ADDRESS: "nope" }), GAS_TOPUP_WALLET);
});

test("Saturday 00:00 Lagos is Friday 23:00 UTC", () => {
  assert.equal(lagosSaturday(Date.UTC(2026, 11, 11, 22, 59)), null); // Friday 23:59 Lagos
  assert.equal(lagosSaturday(Date.UTC(2026, 11, 11, 23, 0)), "2026-12-12"); // Saturday 00:00 Lagos
  assert.equal(lagosSaturday(Date.UTC(2026, 11, 12, 22, 59)), "2026-12-12"); // Saturday 23:59 Lagos
  assert.equal(lagosSaturday(Date.UTC(2026, 11, 12, 23, 0)), null); // Sunday 00:00 Lagos
});

test("bot wallet per chain: its own entry, else the service's", () => {
  const env = {
    AUTOMATION_WALLET_ADDRESS: "0x1111111111111111111111111111111111111111",
    EVM_CHAIN_AUTOMATION_KEYS_JSON: '{"56": {"walletAddress": "0x2222222222222222222222222222222222222222", "contractVerified": true}, "8453": {"contractVerified": true}}',
  };
  assert.equal(chainBotWallet(56, env), "0x2222222222222222222222222222222222222222");
  assert.equal(chainBotWallet(8453, env), "0x1111111111111111111111111111111111111111");
  assert.equal(chainBotWallet(56, { EVM_CHAIN_AUTOMATION_KEYS_JSON: "{" }), null);
});

test("recipients: bot, Quick Rounds operator on Asset Chain only, validators once, never the top-up wallet", () => {
  const env = {
    AUTOMATION_WALLET_ADDRESS: "0x1111111111111111111111111111111111111111",
    QUICK_ROUNDS_OPERATOR_PRIVATE_KEY: KEY,
    VERIFY_VALIDATOR_ADDRESSES: "0x3333333333333333333333333333333333333333, not-an-address",
  };
  const onchain = [
    "0x3333333333333333333333333333333333333333",
    "0x4444444444444444444444444444444444444444",
    "0x0000000000000000000000000000000000000000",
    GAS_TOPUP_WALLET,
  ];
  const asset = weeklyRecipients({ chainId: 42420, isDefault: true, onchainValidators: onchain, topUpWallet: GAS_TOPUP_WALLET, env });
  assert.deepEqual(asset.map((w) => [w.role, w.label]), [
    ["bot", "Bot"], ["owner", "Owner"], ["quick-rounds", "Quick Rounds operator"], ["validator", "Validator 1"], ["validator", "Validator 2"],
  ]);
  assert.equal(asset[1].address, GAS_OWNER_WALLET);
  assert.equal(asset[2].address, KEY_ADDRESS);
  const bnb = weeklyRecipients({ chainId: 56, isDefault: false, onchainValidators: onchain, topUpWallet: GAS_TOPUP_WALLET, env });
  assert.deepEqual(bnb.map((w) => w.label), ["Bot", "Owner", "Validator 1", "Validator 2"]);
  assert.deepEqual(weeklyRecipients({ chainId: 56, isDefault: false, onchainValidators: [], env: {} }).map((w) => [w.role, w.address]), [["owner", GAS_OWNER_WALLET]]);
  // Every chain, testnet included, sends the owner wallet its gas.
  assert.deepEqual(weeklyRecipients({ chainId: 42421, isDefault: true, onchainValidators: [], env: {} }).map((w) => w.role), ["owner"]);
  // The owner wallet is never sent gas twice, and the setting can name another wallet.
  assert.equal(weeklyRecipients({ chainId: 8453, isDefault: false, onchainValidators: [GAS_OWNER_WALLET], env: {} }).length, 1);
  assert.equal(gasOwnerWallet({ GAS_OWNER_WALLET_ADDRESS: KEY_ADDRESS }), KEY_ADDRESS);
  assert.equal(gasOwnerWallet({ GAS_OWNER_WALLET_ADDRESS: "nope" }), GAS_OWNER_WALLET);
});
