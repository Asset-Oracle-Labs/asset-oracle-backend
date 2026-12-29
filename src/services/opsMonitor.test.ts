import test from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "viem";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { dailyUse, daysLeft, operatingWallets, reserveAccount, mergeValidators } = await import("./opsMonitor.js");
const { overdueMarkets, lagosNow } = await import("./opsReports.js");
const { stalledJobs } = await import("../workers/jobHealth.js");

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

test("the top-up wallet's account is read safely from its key", () => {
  assert.equal(reserveAccount({}), null);
  assert.equal(reserveAccount({ GAS_TOPUP_PRIVATE_KEY: "0xshort" }), null);
  assert.equal(reserveAccount({ GAS_TOPUP_PRIVATE_KEY: KEY })?.address, "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf");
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

test("low gas: under two days left is low, under half a day is nearly empty, using the higher of average and last day", async () => {
  const { gasLevel, recentDailyUse } = await import("./opsMonitor.js");
  const snaps = (values: string[]) => values.map((value, index) => ({ day: `2026-12-${20 + index}`, balanceWei: parseEther(value) }));
  // 0.2 a day for a week, then a 0.65 day: the jump counts.
  const history = snaps(["3", "2.8", "2.6", "2.4", "2.2", "2.0", "1.35", "1.3"]);
  assert.equal(recentDailyUse(history), parseEther("0.65"));
  assert.deepEqual(gasLevel(parseEther("5"), parseEther("0.65")).level, "ok");
  assert.deepEqual(gasLevel(parseEther("1"), parseEther("0.65")), { level: "low", daysLeft: 1.5 });
  assert.deepEqual(gasLevel(parseEther("0.2"), parseEther("0.65")), { level: "empty", daysLeft: 0.3 });
  // No use known yet: a fixed floor.
  assert.equal(gasLevel(parseEther("0.04"), null).level, "low");
  assert.equal(gasLevel(parseEther("0.001"), null).level, "empty");
  assert.equal(gasLevel(parseEther("1"), null).level, "ok");
  assert.equal(recentDailyUse([]), null);
});
