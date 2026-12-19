import test from "node:test";
import assert from "node:assert/strict";
import { parseEther, parseUnits } from "viem";
import {
  GAS_TOPUP_WALLET, OWNER_WALLET, chainBotWallet, expectedTopUpWallet, gasPeriod, gasSchedule, lagosMonthlyGasDay, lagosSaturday,
  monthlyAmount, scheduledAmount, weeklyAmount, weeklyGasOn, weeklyRecipients,
} from "./weeklyGasRules.js";

const KEY = `0x${"0".repeat(63)}1`; // the well-known test key 1, never funded
const KEY_ADDRESS = "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf";

test("weekly amounts: testnet only, changeable, never above 100 times the default", () => {
  assert.equal(weeklyAmount(42421, 18, {}), parseEther("0.1"));
  assert.equal(weeklyAmount(137, 18, {}), 0n); // a chain with no amount gets nothing
  assert.equal(weeklyAmount(42421, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"42421": "0.2"}' }), parseEther("0.2"));
  assert.equal(weeklyAmount(42421, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"42421": 0}' }), 0n);
  assert.equal(weeklyAmount(42421, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"42421": "11"}' }), 0n); // over 100 x 0.1
  assert.equal(weeklyAmount(42421, 18, { GAS_WEEKLY_AMOUNTS_JSON: "not json" }), parseEther("0.1"));
  assert.equal(weeklyAmount(42421, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"42421": "-1"}' }), 0n);
  assert.equal(weeklyAmount(137, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"137": "0.001"}' }), parseEther("0.001"));
  assert.equal(weeklyAmount(137, 18, { GAS_WEEKLY_AMOUNTS_JSON: '{"137": "0.5"}' }), 0n);
  // Mainnet chains are monthly now: an old weekly setting for them sends nothing weekly.
  for (const chainId of [42420, 56, 8453]) {
    assert.equal(weeklyAmount(chainId, 18, {}), 0n);
    assert.equal(weeklyAmount(chainId, 18, { GAS_WEEKLY_AMOUNTS_JSON: `{"${chainId}": "0.001"}` }), 0n);
  }
});

test("schedule: testnet weekly, mainnet chains monthly", () => {
  assert.equal(gasSchedule(42421), "weekly");
  assert.equal(gasSchedule(42420), "monthly");
  assert.equal(gasSchedule(56), "monthly");
  assert.equal(gasSchedule(8453), "monthly");
});

test("monthly amounts per role: the owner's figures of 19 Dec 2026", () => {
  assert.equal(monthlyAmount(42420, "bot", 18, {}), parseEther("5"));
  assert.equal(monthlyAmount(42420, "quick-rounds", 18, {}), parseEther("3"));
  assert.equal(monthlyAmount(42420, "validator", 18, {}), parseEther("0.05"));
  assert.equal(monthlyAmount(56, "bot", 18, {}), parseEther("0.02"));
  assert.equal(monthlyAmount(56, "validator", 18, {}), parseEther("0.001"));
  assert.equal(monthlyAmount(56, "quick-rounds", 18, {}), 0n); // no Quick Rounds on BNB Chain
  assert.equal(monthlyAmount(8453, "bot", 18, {}), parseEther("0.002"));
  assert.equal(monthlyAmount(8453, "validator", 18, {}), parseEther("0.0001"));
  assert.equal(monthlyAmount(8453, "quick-rounds", 18, {}), 0n);
  assert.equal(monthlyAmount(42421, "bot", 18, {}), 0n); // testnet is weekly
  assert.equal(scheduledAmount(42421, "validator", 18, {}), parseEther("0.1"));
  assert.equal(scheduledAmount(56, "bot", 18, {}), parseEther("0.02"));
});

test("monthly amounts: changeable per role, never above 10 times the default", () => {
  const env = { GAS_MONTHLY_AMOUNTS_JSON: '{"56": {"bot": "0.03", "validator": "0"}, "8453": {"bot": "1"}, "42420": {"quick-rounds": 30}}' };
  assert.equal(monthlyAmount(56, "bot", 18, env), parseEther("0.03"));
  assert.equal(monthlyAmount(56, "validator", 18, env), 0n); // "0" turns the role off
  assert.equal(monthlyAmount(8453, "bot", 18, env), 0n); // over 10 x 0.002
  assert.equal(monthlyAmount(8453, "validator", 18, env), parseEther("0.0001")); // untouched role keeps its default
  assert.equal(monthlyAmount(42420, "quick-rounds", 18, env), parseEther("30")); // exactly 10 x is allowed
  assert.equal(monthlyAmount(56, "quick-rounds", 18, { GAS_MONTHLY_AMOUNTS_JSON: '{"56": {"quick-rounds": "0.01"}}' }), 0n);
  assert.equal(monthlyAmount(56, "bot", 18, { GAS_MONTHLY_AMOUNTS_JSON: "not json" }), parseEther("0.02"));
  assert.equal(monthlyAmount(56, "bot", 18, { GAS_MONTHLY_AMOUNTS_JSON: '{"56": "0.03"}' }), parseEther("0.02")); // needs per role
});

test("monthly gas goes out on the 3rd of each month, Lagos time", () => {
  assert.equal(lagosMonthlyGasDay(Date.UTC(2027, 0, 2, 22, 59)), null); // 2 Jan 23:59 Lagos
  assert.equal(lagosMonthlyGasDay(Date.UTC(2027, 0, 2, 23, 0)), "2027-01"); // 3 Jan 00:00 Lagos
  assert.equal(lagosMonthlyGasDay(Date.UTC(2027, 0, 3, 22, 59)), "2027-01"); // 3 Jan 23:59 Lagos
  assert.equal(lagosMonthlyGasDay(Date.UTC(2027, 0, 3, 23, 0)), null); // 4 Jan 00:00 Lagos
  assert.equal(lagosMonthlyGasDay(Date.UTC(2026, 11, 19, 10, 0)), null);
  assert.equal(gasPeriod(56, Date.UTC(2027, 1, 3, 8, 0)), "2027-02");
  assert.equal(gasPeriod(56, Date.UTC(2026, 11, 12, 8, 0)), null); // a Saturday is nothing to a monthly chain
  assert.equal(gasPeriod(42421, Date.UTC(2026, 11, 12, 8, 0)), "2026-12-12");
  assert.equal(gasPeriod(42421, Date.UTC(2027, 1, 3, 8, 0)), null); // 3 Feb 2027 is a Wednesday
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

test("recipients: bot, Quick Rounds operator on Asset Chain only, validators once, never the top-up or owner wallet", () => {
  const env = {
    AUTOMATION_WALLET_ADDRESS: "0x1111111111111111111111111111111111111111",
    QUICK_ROUNDS_OPERATOR_PRIVATE_KEY: KEY,
    VERIFY_VALIDATOR_ADDRESSES: `0x3333333333333333333333333333333333333333, not-an-address, ${OWNER_WALLET}`,
  };
  const onchain = [
    "0x3333333333333333333333333333333333333333",
    "0x4444444444444444444444444444444444444444",
    "0x0000000000000000000000000000000000000000",
    GAS_TOPUP_WALLET,
    OWNER_WALLET.toLowerCase(),
  ];
  const asset = weeklyRecipients({ chainId: 42420, isDefault: true, onchainValidators: onchain, topUpWallet: GAS_TOPUP_WALLET, env });
  assert.deepEqual(asset.map((w) => [w.role, w.label]), [
    ["bot", "Bot"], ["quick-rounds", "Quick Rounds operator"], ["validator", "Validator 1"], ["validator", "Validator 2"],
  ]);
  assert.equal(asset[1].address, KEY_ADDRESS);
  const bnb = weeklyRecipients({ chainId: 56, isDefault: false, onchainValidators: onchain, topUpWallet: GAS_TOPUP_WALLET, env });
  assert.deepEqual(bnb.map((w) => w.label), ["Bot", "Validator 1", "Validator 2"]);
  // The owner wallet gets nothing on any chain, testnet included, even when it is set as the bot.
  for (const chainId of [42421, 42420, 56, 8453]) {
    assert.deepEqual(weeklyRecipients({ chainId, isDefault: true, onchainValidators: [], env: {} }), []);
    assert.deepEqual(weeklyRecipients({ chainId, isDefault: true, onchainValidators: [OWNER_WALLET], env: { AUTOMATION_WALLET_ADDRESS: OWNER_WALLET } }), []);
  }
});
