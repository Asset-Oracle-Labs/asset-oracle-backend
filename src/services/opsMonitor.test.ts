import test from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "viem";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { dailyUse, daysLeft, gasReserveAddress, lowGasWei, operatingWallets, topUpAmount, validatorDailyWei, mergeValidators } = await import("./opsMonitor.js");
const { overdueMarkets, lagosNow } = await import("./opsReports.js");
const { restartAlertsOn, stalledJobs } = await import("../workers/jobHealth.js");

const KEY = `0x${"0".repeat(63)}1`; // the well-known test key 1, never funded

test("operating wallets: bot, Quick Rounds operator (address from its key) and validators, without duplicates", () => {
  const wallets = operatingWallets({
    AUTOMATION_WALLET_ADDRESS: "0x1111111111111111111111111111111111111111",
    QUICK_ROUNDS_OPERATOR_PRIVATE_KEY: KEY,
    VERIFY_VALIDATOR_ADDRESSES: "0x2222222222222222222222222222222222222222, not-an-address, 0x1111111111111111111111111111111111111111",
  });
  assert.deepEqual(wallets.map((w) => [w.role, w.label]), [["bot", "Bot"], ["quick-rounds", "Quick Rounds operator"], ["validator", "Validator 1"]]);
  assert.equal(wallets[1].address, "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf");
  assert.deepEqual(operatingWallets({ QUICK_ROUNDS_OPERATOR_PRIVATE_KEY: "0xshort" }), []);
});

test("daily use counts only days the balance fell; days left follows", () => {
  const s = (day: string, rwa: string) => ({ day, balanceWei: parseEther(rwa) });
  const history = [s("2026-12-01", "3"), s("2026-12-02", "2.8"), s("2026-12-03", "5"), s("2026-12-04", "4.6")];
  assert.equal(dailyUse(history), parseEther("0.3")); // (0.2 + 0.4) / 2; the top-up day is skipped
  assert.equal(daysLeft(parseEther("4.6"), parseEther("0.3")), 15.3);
  assert.equal(dailyUse([s("2026-12-01", "1")]), null);
  assert.equal(daysLeft(parseEther("1"), null), null);
});

test("top-ups only for low wallets, up to the target, within today's cap", () => {
  const low = parseEther("0.5");
  const target = parseEther("2");
  assert.equal(topUpAmount(parseEther("0.4"), low, target, parseEther("5")), parseEther("1.6"));
  assert.equal(topUpAmount(parseEther("0.4"), low, target, parseEther("1")), parseEther("1"));
  assert.equal(topUpAmount(parseEther("0.6"), low, target, parseEther("5")), 0n);
  assert.equal(topUpAmount(parseEther("0.1"), low, target, 0n), 0n);
});

test("settings: low-gas line and the gas reserve are read safely", () => {
  assert.equal(lowGasWei({}), parseEther("0.5"));
  assert.equal(lowGasWei({ BOT_LOW_GAS_RWA: "1.25" }), parseEther("1.25"));
  assert.equal(lowGasWei({ BOT_LOW_GAS_RWA: "lots" }), parseEther("0.5"));
  assert.equal(gasReserveAddress({}), null);
  assert.equal(gasReserveAddress({ GAS_TOPUP_PRIVATE_KEY: KEY }), "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf");
});

test("overdue markets: still open or closed a day after the result was due; disputes wait", () => {
  const now = Date.UTC(2026, 11, 3, 12);
  const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000);
  const rows = [
    { id: "a", resolvesAt: at(30), status: 1 },
    { id: "b", resolvesAt: at(30), status: 3 },
    { id: "c", resolvesAt: at(10), status: 1 },
    { id: "d", resolvesAt: at(30), status: 2 },
    { id: "e", resolvesAt: at(30), status: null },
  ];
  assert.deepEqual(overdueMarkets(rows, now).map((r) => r.id), ["a"]);
});

test("Lagos clock and the bot watchdogs", () => {
  assert.deepEqual(lagosNow(Date.UTC(2026, 11, 3, 23, 30)), { date: "2026-12-04", hour: 0 });
  const jobs = [{ name: "lifecycle", everyMs: 60_000, timeoutMs: 540_000 }];
  const now = 1_000_000_000;
  assert.deepEqual(stalledJobs(jobs, new Map([["lifecycle", now - 5 * 60_000]]), now), []);
  assert.deepEqual(stalledJobs(jobs, new Map([["lifecycle", now - 20 * 60_000]]), now), [{ name: "lifecycle", minutes: 20 }]);
  assert.equal(restartAlertsOn({}, "mainnet"), true);
  assert.equal(restartAlertsOn({}, "testnet"), false);
  assert.equal(restartAlertsOn({ BOT_RESTART_ALERTS: "true" }, "testnet"), true);
});

test("validators' daily gas: 0.2 RWA on testnet, 0.02 RWA on mainnet", () => {
  assert.equal(validatorDailyWei({}, "testnet"), parseEther("0.2"));
  assert.equal(validatorDailyWei({}, "mainnet"), parseEther("0.02"));
  assert.equal(validatorDailyWei({ GAS_VALIDATOR_DAILY_RWA: "0" }, "mainnet"), 0n);
  assert.equal(validatorDailyWei({ GAS_VALIDATOR_DAILY_RWA: "0" }, "testnet"), 0n);
  assert.equal(validatorDailyWei({ GAS_VALIDATOR_DAILY_RWA: "0.5" }, "mainnet"), parseEther("0.5"));
  assert.equal(validatorDailyWei({ GAS_VALIDATOR_DAILY_RWA: "abc" }, "testnet"), 0n);
});

test("validators read on-chain are added once and numbered after the configured ones", () => {
  const configured = [
    { role: "bot" as const, label: "Bot", address: "0xc476bcbbF4ebF0D11AfA513B19b70e1f1A1Af39E" as const },
    { role: "validator" as const, label: "Validator 1", address: "0xE2D80c543b5f83A1eD75c0E334ae56007cFFCF9c" as const },
  ];
  const merged = mergeValidators(configured, [
    "0xe2d80c543b5f83a1ed75c0e334ae56007cffcf9c", // already listed
    "0x9B829CEdfaded274dbe89e2495f4816E1195A49D",
    "0x0000000000000000000000000000000000000000", // empty seat
    "not an address",
  ]);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[2], { role: "validator", label: "Validator 2", address: "0x9B829CEdfaded274dbe89e2495f4816E1195A49D" });
  assert.equal(mergeValidators([], []).length, 0);
});
