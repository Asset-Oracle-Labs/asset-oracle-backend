import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { predictionPoints, lagosDay, streakLength, streakPoints, capped, DAILY_CAP, pointsTargets, refundEarnsPoints } = await import("./pointsEngine.js");
const { parseEvmChainRegistry } = await import("../config/chainRegistry.js");
const { tierFor, seasonOf } = await import("./pointsStore.js");
const { boosterDecision, boosterSettings } = await import("./holderBooster.js");

test("a settled prediction: 10, plus 1 per whole unit up to 50, plus 10 when right; nothing under 1 unit", () => {
  assert.equal(predictionPoints(0.5, true), 0);
  assert.equal(predictionPoints(1, false), 11);
  assert.equal(predictionPoints(5.9, true), 25);
  assert.equal(predictionPoints(500, true), 70);
  assert.equal(predictionPoints(500, false), 60);
});

test("refunds earn half points only on two-sided markets that were cancelled or ended INVALID (audit N1)", () => {
  const both = { totalYes: 5_000_000n, totalNo: 3_000_000n };
  assert.equal(refundEarnsPoints({ ...both, status: 5, outcome: 0 }), true); // cancelled by the owner
  assert.equal(refundEarnsPoints({ ...both, status: 3, outcome: 3 }), true); // settled INVALID
  assert.equal(refundEarnsPoints({ totalYes: 5_000_000n, totalNo: 0n, status: 4, outcome: 0 }), false); // one side: voided
  assert.equal(refundEarnsPoints({ totalYes: 0n, totalNo: 2_000_000n, status: 5, outcome: 0 }), false); // cancelled, one side
  assert.equal(refundEarnsPoints({ totalYes: 0n, totalNo: 0n, status: 3, outcome: 3 }), false);
  assert.equal(refundEarnsPoints({ ...both, status: 4, outcome: 0 }), false); // under the minimum, or Verify timed out
  assert.equal(refundEarnsPoints({ ...both, status: 3, outcome: 1 }), false); // a real result is not a refund
});

test("streaks: days in a row ending on the day, at most 7, 5 points a day", () => {
  const days = new Set(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
  assert.equal(streakLength(days, "2026-12-04"), 4);
  assert.equal(streakLength(days, "2026-12-06"), 0);
  assert.equal(streakLength(new Set(Array.from({ length: 10 }, (_, i) => `2026-11-${String(20 + i).padStart(2, "0")}`)), "2026-11-29"), 7);
  assert.equal(streakPoints(4), 20);
  assert.equal(streakPoints(9), 35);
  assert.equal(lagosDay(Date.UTC(2026, 11, 4, 23, 30)), "2026-12-05"); // 00:30 in Lagos
});

test("daily cap of 500", () => {
  assert.equal(DAILY_CAP, 500);
  assert.equal(capped(70, 0), 70);
  assert.equal(capped(70, 480), 20);
  assert.equal(capped(70, 500), 0);
  assert.equal(capped(70, 900), 0);
});

test("tiers and seasons", () => {
  assert.deepEqual(tierFor(0), { tier: null, next: "Bronze", pointsToNext: 100 });
  assert.deepEqual(tierFor(100), { tier: "Bronze", next: "Silver", pointsToNext: 900 });
  assert.deepEqual(tierFor(5_000), { tier: "Gold", next: "Diamond", pointsToNext: 15_000 });
  assert.deepEqual(tierFor(25_000), { tier: "Diamond", next: null, pointsToNext: null });
  assert.equal(seasonOf(Date.UTC(2026, 10, 30, 23, 30)), "2026-12"); // 00:30 on 1 December in Lagos
});

test("booster: either holding is enough; a failed check alone decides nothing", () => {
  assert.equal(boosterDecision({ holds: true }, null), true);
  assert.equal(boosterDecision(null, { holds: true }), true);
  assert.equal(boosterDecision({ holds: false }, { holds: false }), false);
  assert.equal(boosterDecision({ holds: false }, null), null);
  assert.equal(boosterSettings({}).shalomMin, 100_000);
  assert.equal(boosterSettings({ POINTS_BOOSTER_ENABLED: "false" }).on, false);
});

const REGISTRY = parseEvmChainRegistry(JSON.stringify([
  { key: "asset-chain", chainId: 42420, name: "Asset Chain", environment: "mainnet", rpcUrls: ["https://mainnet-rpc.assetchain.org"], explorerUrl: "https://scan.assetchain.org", nativeCurrency: { name: "RWA", symbol: "RWA" }, default: true, contracts: { marketManager: "0xeEAdC533d97cC4A04c94863cad52b2b098D74c37" }, tokens: { USDT: { address: "0x26E490d30e73c36800788DC6d6315946C4BbEa24", decimals: 18 } } },
  { key: "bnb-smart-chain", chainId: 56, name: "BNB Smart Chain", environment: "mainnet", rpcUrls: ["https://bsc-dataseed.binance.org"], explorerUrl: "https://bscscan.com", nativeCurrency: { name: "BNB", symbol: "BNB" }, contracts: { marketManager: "0xeEAdC533d97cC4A04c94863cad52b2b098D74c37" }, tokens: { USDT: { address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 } } },
  { key: "base", chainId: 8453, name: "Base", environment: "mainnet", rpcUrls: ["https://mainnet.base.org"], explorerUrl: "https://basescan.org", nativeCurrency: { name: "Ether", symbol: "ETH" }, contracts: { marketManager: "0xA356e98F1fbCad37Cd02889a4107cD8657036D0F" }, tokens: { USDT: { address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6 } } },
]));

test("points: one chain keeps the service's manager and existing keys", () => {
  const targets = pointsTargets(REGISTRY.slice(0, 1), { name: "mainnet", chainId: 42420 }, "0xABC0000000000000000000000000000000000001", 18);
  assert.deepEqual(targets, [{ chainId: 42420, manager: "0xabc0000000000000000000000000000000000001", decimals: 18, refPrefix: "" }]);
  assert.deepEqual(pointsTargets(REGISTRY, { name: "testnet", chainId: 42421 }, undefined, 6), []);
});

test("points: every enabled chain counts, and only the default chain keeps unprefixed keys", () => {
  const targets = pointsTargets(REGISTRY, { name: "mainnet", chainId: 42420 }, undefined, 18);
  assert.deepEqual(targets.map((t) => [t.chainId, t.decimals, t.refPrefix]), [[42420, 18, ""], [56, 18, "56:"], [8453, 6, "8453:"]]);
  // Same manager address on Asset Chain and BNB Chain, yet the processed-market keys never collide.
  assert.notEqual(`${targets[0].refPrefix}${targets[0].manager}:5`, `${targets[1].refPrefix}${targets[1].manager}:5`);
});
