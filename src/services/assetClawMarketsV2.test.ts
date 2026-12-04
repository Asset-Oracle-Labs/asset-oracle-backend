import test from "node:test";
import assert from "node:assert/strict";
import {
  activity24h, activityChangePercent, assetClawTokenEligible, minLiquidityUsd, nftSalesInWindow, parseAssetClawToken,
  parseCandles, parseNftSales, parseSnapshotAt, readSignature,
} from "./assetClaw.js";

const HOUR = 3_600_000;
const END = Date.UTC(2026, 11, 4, 12, 0, 0);

test("thin-pool guard: liquidity, flags and safety level", () => {
  const token = parseAssetClawToken({ address: "0xAbC0000000000000000000000000000000000001", symbol: "XYZ", mainPool: "0x1111111111111111111111111111111111111111", liquidityUsd: 1500, safetyLevel: "medium", verified: true });
  assert.equal(minLiquidityUsd({}), 1000);
  assert.equal(minLiquidityUsd({ ASSETCLAW_MIN_LIQUIDITY_USD: "0" }), 0);
  assert.deepEqual(assetClawTokenEligible(token, 1000), { ok: true });
  assert.equal(assetClawTokenEligible({ ...token, liquidity_usd: 122 }, 1000).ok, false);
  assert.equal(assetClawTokenEligible({ ...token, liquidity_usd: 122 }, 0).ok, true);
  assert.equal(assetClawTokenEligible({ ...token, thinLiquidity: true }, 0).ok, false);
  assert.equal(assetClawTokenEligible({ ...token, hidden: true }, 0).ok, false);
  assert.equal(assetClawTokenEligible({ ...token, revoked: true }, 0).ok, false);
  assert.equal(assetClawTokenEligible({ ...token, safetyLevel: "low" }, 0).ok, false);
  assert.equal(assetClawTokenEligible({ ...token, mainPool: null }, 0).ok, false);
  assert.equal(assetClawTokenEligible({ ...token, liquidity_usd: null }, 1000).ok, false);
});

test("volume and trades: whole hours only, compared with the day before", () => {
  const rows = [];
  for (let h = 48; h >= 1; h--) rows.push({ t: (END - h * HOUR) / 1000, c: 2, volUsd: h <= 24 ? 30 : 20, trades: h <= 24 ? 3 : 2 });
  rows.push({ t: END / 1000, c: 2, volUsd: 999, trades: 99 }); // the hour after the window: never counted
  const candles = parseCandles(rows);
  assert.deepEqual(activity24h(candles, END), { volume_usd: 720, trades: 72 });
  assert.deepEqual(activity24h(candles, END + 20 * 60_000), { volume_usd: 720, trades: 72 }); // 12:20 counts up to 12:00
  const change = activityChangePercent(candles, END);
  assert.equal(change.volume_change_24h_pct, 50);
  assert.equal(change.trades_change_24h_pct, 50);
  assert.equal(activityChangePercent(parseCandles(rows.slice(24)), END).volume_change_24h_pct, null); // nothing the day before
});

test("NFT sales: only sales inside the 7 days before the observation time", () => {
  const page = parseNftSales([
    { kind: "sale", tokenId: "7", ts: new Date(END - HOUR).toISOString(), txHash: "0x1", paidUsd: 40 },
    { kind: "transfer", tokenId: "8", ts: new Date(END - 2 * HOUR).toISOString(), txHash: "0x2" },
    { kind: "sale", tokenId: "9", ts: new Date(END - 8 * 24 * HOUR).toISOString(), txHash: "0x3", paidUsd: 10 },
    { kind: "sale", tokenId: "10", ts: new Date(END + HOUR).toISOString(), txHash: "0x4", paidUsd: 10 },
  ]);
  assert.equal(page.rows, 4);
  assert.equal(page.oldestMs, END - 8 * 24 * HOUR);
  assert.deepEqual(nftSalesInWindow(page.sales, END).map((sale) => sale.tokenId), ["7"]);
});

test("as-of snapshot and signature headers", () => {
  const snap = parseSnapshotAt({ snapshot: { priceUsd: 0.5, volume24h: 100, liquidityUsd: 2000, holders: 12, marketCap: 9, ageSeconds: 600, hour: "2026-12-04T11:00:00Z", block: 123 } });
  assert.equal(snap?.values.price_usd, 0.5);
  assert.equal(snap?.ageSeconds, 600);
  assert.equal(parseSnapshotAt({ snapshot: null }), null);
  const headers = new Map([["x-assetclaw-signature", "c2ln"], ["x-assetclaw-signed-at", "2026-12-04T12:00:00Z"], ["x-assetclaw-key-id", "k1"], ["x-assetclaw-body-sha256", "ab"]]);
  assert.deepEqual(readSignature({ get: (name) => headers.get(name) ?? null }, "/tokens/0x1"), { signature: "c2ln", signedAt: "2026-12-04T12:00:00Z", keyId: "k1", bodySha256: "ab", path: "/v1/tokens/0x1" });
  assert.equal(readSignature({ get: () => null }, "/x"), null);
});
