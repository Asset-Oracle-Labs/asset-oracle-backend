import { strict as assert } from "node:assert";
import test from "node:test";
import { assetClawTokenEligible, hourlyUsdTrend, listingSnapshotFromCandles, medianChangePercent, medianPrice24h, minLiquidityUsdFor, parseAssetClawToken, parseCandles, parseTokenHistory, trendFromHistory } from "./assetClaw.js";

const H = 3_600_000;
const T = Date.UTC(2026, 11, 3, 10, 0); // observation time

test("candles parse from seconds or milliseconds and sort by time", () => {
  const candles = parseCandles([{ t: T / 1000, c: 2 }, { t: T - H, c: "1.5" }, { t: T, c: 0 }, { foo: 1 }]);
  assert.deepEqual(candles, [{ t: T - H, c: 1.5 }, { t: T, c: 2 }]);
  assert.deepEqual(parseCandles({ candles: [{ t: T, c: 3 }] }), [{ t: T, c: 3 }]);
});

test("the 24-hour median carries the last traded price through quiet hours", () => {
  // Price 1 for the first 12 hours of the window, then one trade at 3 that holds for the last 12.
  const candles = [{ t: T - 30 * H, c: 1 }, { t: T - 12 * H, c: 3 }];
  assert.equal(medianPrice24h(candles, T, true), 2);
  // token1: prices are inverted (1/1 and 1/3).
  assert.ok(Math.abs(medianPrice24h(candles, T, false)! - (1 + 1 / 3) / 2) < 1e-12);
});

test("pumping the price for a few hours cannot move the median", () => {
  const steady = Array.from({ length: 48 }, (_, i) => ({ t: T - (48 - i) * H, c: 1 }));
  const pumped = [...steady.slice(0, 42), ...Array.from({ length: 6 }, (_, i) => ({ t: T - (6 - i) * H, c: 10 }))];
  assert.equal(medianChangePercent(pumped, T, true).median_price_change_24h_pct, 0);
  assert.equal(medianChangePercent(steady, T, true).median_price_change_24h_pct, 0);
  // A move that lasts most of the day does count.
  const realMove = [...steady.slice(0, 30), ...Array.from({ length: 18 }, (_, i) => ({ t: T - (18 - i) * H, c: 1.2 }))];
  assert.ok(Math.abs(medianChangePercent(realMove, T, true).median_price_change_24h_pct! - 20) < 1e-9);
});

test("no recent trades, or too short a history, gives no value", () => {
  assert.equal(medianPrice24h([{ t: T - 20 * 24 * H, c: 1 }], T, true), null);
  assert.equal(medianPrice24h([{ t: T - 2 * H, c: 1 }], T, true), null); // only 2 of 24 hours priced
  assert.equal(medianChangePercent([{ t: T - 10 * H, c: 1 }], T, true).median_price_change_24h_pct, null);
});

test("token fields map from AssetClaw's names", () => {
  const token = parseAssetClawToken({ address: "0xF20F989CAF263C513F9183B4FED88F14FC04C8DB", symbol: "SHALOM", mainPool: "0x" + "a".repeat(40), thinLiquidity: true, priceUsd: 0.01, volume24h: "50", liquidityUsd: 300, holders: 120, marketCap: null });
  assert.equal(token.address, "0xf20f989caf263c513f9183b4fed88f14fc04c8db");
  assert.equal(token.mainPool, "0x" + "a".repeat(40));
  assert.equal(token.thinLiquidity, true);
  assert.equal(token.volume_24h_usd, 50);
  assert.equal(token.market_cap_usd, null);
});

test("the card snapshot is the listing median in US dollars, its 24-hour move and the last day's prices", () => {
  // Pool price 2 (token units) for the day before yesterday, then 2.2 for the last day; the token is worth $0.11 now.
  const candles = [
    ...Array.from({ length: 24 }, (_, i) => ({ t: T - 48 * H + i * H, c: 2 })),
    ...Array.from({ length: 24 }, (_, i) => ({ t: T - 24 * H + i * H, c: 2.2 })),
  ];
  const snapshot = listingSnapshotFromCandles(candles, T, true, 0.11);
  assert.ok(snapshot);
  assert.equal(snapshot.value, 0.11); // median 2.2 pool units = $0.11
  assert.equal(snapshot.change24h, 10); // 2.2 vs 2
  assert.equal(snapshot.trend?.length, 24);
  assert.equal(snapshot.trend?.at(-1), 0.11);
});

test("no card snapshot without a USD price or enough history", () => {
  const candles = Array.from({ length: 24 }, (_, i) => ({ t: T - 24 * H + i * H, c: 2 }));
  assert.equal(listingSnapshotFromCandles(candles, T, true, null), null);
  assert.equal(listingSnapshotFromCandles([{ t: T - H, c: 2 }], T, true, 0.1), null);
});

test("the card chart works for thin tokens: hourly prices in dollars, carried through quiet hours", () => {
  // One trade 3 days ago, one 2 hours ago: no median needed, the chart still draws.
  const candles = [{ t: T - 72 * H, c: 2 }, { t: T - 2 * H, c: 4 }];
  const chart = hourlyUsdTrend(candles, T, true, 0.4);
  assert.ok(chart);
  assert.equal(chart.trend.length, 24);
  assert.equal(chart.trend[0], 0.2);
  assert.equal(chart.trend.at(-1), 0.4);
  assert.equal(chart.change24h, 100);
  // token1 side: prices are inverted before converting to dollars.
  const inverted = hourlyUsdTrend([{ t: T - 5 * H, c: 0.5 }], T, false, 2);
  assert.equal(inverted?.trend.at(-1), 2);
});

test("no trades at all gives no chart (never a made-up flat line); no price gives nothing", () => {
  assert.equal(hourlyUsdTrend([], T, true, 0.123456789), null);
  assert.equal(hourlyUsdTrend([{ t: T - H, c: 1 }], T, true, null), null);
});

test("candles also parse from ISO times, other field names and array rows", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  assert.deepEqual(parseCandles([{ t: iso(T), c: 2, volUsd: 5, trades: 1 }, { time: iso(T - H), close: "1.5" }]), [
    { t: T - H, c: 1.5 }, { t: T, c: 2, v: 5, n: 1 },
  ]);
  assert.deepEqual(parseCandles({ items: [[T / 1000, 1, 1, 1, 4, 10, 2]] }), [{ t: T, c: 4, v: 10, n: 2 }]);
  assert.deepEqual(parseCandles({ pool: "0x1", interval: "1h", list: [{ ts: T, c: 3 }] }), [{ t: T, c: 3 }]);
});

test("token history parses hourly US dollar snapshots, oldest first", () => {
  const rows = [
    { hour: new Date(T).toISOString(), priceUsd: 2 },
    { snapshot: { takenAt: new Date(T - H).toISOString(), priceUsd: "1.5" } },
    { hour: new Date(T - 2 * H).toISOString(), priceUsd: null },
  ];
  assert.deepEqual(parseTokenHistory(rows), [{ t: T - H, priceUsd: 1.5 }, { t: T, priceUsd: 2 }]);
  assert.deepEqual(parseTokenHistory({ history: rows }), parseTokenHistory(rows));
});

test("the history chart carries prices through missing hours and ends on the live price", () => {
  const points = [{ t: T - 30 * H, priceUsd: 1 }, { t: T - 6 * H, priceUsd: 1.2 }];
  const result = trendFromHistory(points, T, 1.25)!;
  assert.equal(result.trend.length, 24);
  assert.equal(result.trend[0], 1);
  assert.equal(result.trend[result.trend.length - 1], 1.25);
  assert.equal(result.change24h, 25);
  // Nothing in the last 8 days: no chart.
  assert.equal(trendFromHistory([{ t: T - 10 * 24 * H, priceUsd: 1 }], T, 1), null);
  assert.equal(trendFromHistory([], T, 1), null);
});

test("SHALOM and WNT need $500 of pool, other tokens the general minimum; AssetClaw's thin flag skips only the others", () => {
  const shalom = "0xf20f989caf263c513f9183b4fed88f14fc04c8db";
  const wnt = "0xec6943bb984aed25ec96986898721a7f8ab6212e";
  const other = "0x" + "b".repeat(40);
  assert.equal(minLiquidityUsdFor(shalom, {}), 500);
  assert.equal(minLiquidityUsdFor(wnt.toUpperCase().replace("0X", "0x"), {}), 500);
  assert.equal(minLiquidityUsdFor(other, {}), 1000);
  assert.equal(minLiquidityUsdFor(wnt, { ASSETCLAW_PARTNER_MIN_LIQUIDITY_USD: "700" }), 700);
  assert.equal(minLiquidityUsdFor(wnt, { ASSETCLAW_MIN_LIQUIDITY_USD: "0" }), 0); // the guard turned off covers everyone
  const token = (address: string, liquidityUsd: number) => parseAssetClawToken({ address, mainPool: "0x" + "a".repeat(40), thinLiquidity: true, liquidityUsd });
  assert.deepEqual(assetClawTokenEligible(token(wnt, 660), minLiquidityUsdFor(wnt, {})), { ok: true });
  assert.equal(assetClawTokenEligible(token(wnt, 450), minLiquidityUsdFor(wnt, {})).ok, false);
  assert.equal(assetClawTokenEligible(token(other, 5000), minLiquidityUsdFor(other, {})).ok, false); // AssetClaw flags it thin
});
