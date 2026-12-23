import { strict as assert } from "node:assert";
import test from "node:test";
import { binanceCloseAt, coinbaseCloseAt, dueBoundaries, guardReference, priceJumpTooLarge, quickRoundsOnOtherChains, recordInBatchOrSingly, ROUND_SECONDS, toPrice8 } from "./quickRoundsPrice.js";

const T = 1_796_000_100; // a 5-minute boundary (divisible by 300)

test("due boundaries: at least 90 seconds old, inside the 29-minute window, oldest first", () => {
  assert.equal(T % 300, 0);
  assert.deepEqual(dueBoundaries(T + 89).at(-1), T - 300);
  assert.deepEqual(dueBoundaries(T + 90).at(-1), T);
  const due = dueBoundaries(T + 90);
  assert.ok(due.every((time, i) => i === 0 || time - due[i - 1]! === 300));
  assert.ok(due[0]! > T + 90 - 29 * 60);
  assert.ok(due.length <= 6);
});

test("prices are kept exactly to 8 decimals", () => {
  assert.equal(toPrice8("84123.45"), 8_412_345_000_000n);
  assert.equal(toPrice8("84123.123456789"), 8_412_312_345_678n);
  assert.equal(toPrice8("90000"), 9_000_000_000_000n);
  assert.throws(() => toPrice8("-1"));
  assert.throws(() => toPrice8("0"));
  assert.throws(() => toPrice8("abc"));
});

test("Coinbase: the close of the 1-minute candle that ends at the boundary", () => {
  const body = [[T, 1, 2, 3, 99, 5], [T - 60, 84000, 84200, 84100, "84123.45", 12], [T - 120, 1, 2, 3, 4, 5]];
  assert.equal(coinbaseCloseAt(body, T), 8_412_345_000_000n);
  assert.throws(() => coinbaseCloseAt([[T - 120, 1, 2, 3, 4, 5]], T), /no 1-minute candle/);
});

test("Binance: the close of the 1-minute kline that opens a minute before the boundary", () => {
  const body = [[(T - 60) * 1000, "84000.00", "84200.00", "83900.00", "84111.10", "3.2"]];
  assert.equal(binanceCloseAt(body, T), 8_411_110_000_000n);
  assert.throws(() => binanceCloseAt([[T * 1000, "1", "1", "1", "1"]], T), /no 1-minute candle/);
});

test("a move of more than 5% between neighbouring boundaries is refused as a bad reading", () => {
  const p = 9_000_000_000_000n; // 90,000 USD with 8 decimals
  assert.equal(priceJumpTooLarge(p, p), false);
  assert.equal(priceJumpTooLarge(p, (p * 105n) / 100n), false); // exactly 5% up is allowed
  assert.equal(priceJumpTooLarge(p, (p * 95n) / 100n), false); // exactly 5% down is allowed
  assert.equal(priceJumpTooLarge(p, (p * 1051n) / 1000n), true);
  assert.equal(priceJumpTooLarge(p, (p * 949n) / 1000n), true);
  assert.equal(priceJumpTooLarge(p, 1n), true);
  assert.equal(priceJumpTooLarge(0n, p), false); // no previous price: nothing to compare
});

test("each Quick Rounds asset reads its own Coinbase and Binance market", async () => {
  const { coinbaseUrl, binanceUrl } = await import("./quickRoundsPrice.js");
  const t = 1_765_000_200;
  assert.match(coinbaseUrl(t), /products\/BTC-USD\/candles/);
  assert.match(coinbaseUrl(t, "ETH"), /products\/ETH-USD\/candles/);
  assert.match(coinbaseUrl(t, "GOLD"), /products\/PAXG-USD\/candles/);
  assert.match(binanceUrl(t, "SOL"), /symbol=SOLUSDT/);
  assert.match(binanceUrl(t, "BNB"), /symbol=BNBUSDT/);
  assert.match(coinbaseUrl(t, "BNB"), /products\/BNB-USD\/candles/);
  assert.match(binanceUrl(t, "GOLD"), /symbol=PAXGUSDT/);
});

test("only assets with an address are switched on, Bitcoin first", async () => {
  const { configuredQuickAssets } = await import("./quickRoundsPrice.js");
  assert.deepEqual(configuredQuickAssets({}), []);
  const on = configuredQuickAssets({ QUICK_ROUNDS_SOL_ADDRESS: "0xS", QUICK_ROUNDS_ADDRESS: "0xB", QUICK_ROUNDS_ETH_ADDRESS: " " });
  assert.deepEqual(on.map((item) => item.asset), ["BTC", "SOL"]);
});

test("mainnet price: the middle of three exchanges; two must agree within 0.5%", async () => {
  const { middlePrice, krakenCloseAt, krakenUrl } = await import("./quickRoundsPrice.js");
  assert.equal(middlePrice([9_000_000n, 9_100_000n, 1n]), 9_000_000n);
  assert.equal(middlePrice([9_100_000n, 9_000_000n, 9_050_000n]), 9_050_000n);
  assert.equal(middlePrice([10_000n, 10_040n]), 10_020n);
  assert.throws(() => middlePrice([10_000n, 10_060n]), /disagree/);
  assert.throws(() => middlePrice([10_000n]), /Fewer than two/);
  const t = 1_765_000_200;
  const body = { error: [], result: { XXBTZUSD: [[t - 120, "1", "1", "1", "90000.1", "0", "0", 1], [t - 60, "1", "1", "1", "90100.25", "0", "0", 1]], last: t } };
  assert.equal(krakenCloseAt(body, t), 9_010_025_000_000n);
  assert.throws(() => krakenCloseAt({ error: ["EGeneral:Too many requests"] }, t), /unexpected/);
  assert.match(krakenUrl(t, "SOL"), /pair=SOLUSD&interval=1/);
  assert.match(krakenUrl(t, "BNB"), /pair=BNBUSD&interval=1/);
});

test("a blank boundary before a new price doesn't skip the check: the newest earlier price within 30 minutes is used", async () => {
  const T = 1_800_000_000 - (1_800_000_000 % ROUND_SECONDS);
  const onchain = new Map<number, bigint>([[T - 3 * ROUND_SECONDS, 7n], [T - 5 * ROUND_SECONDS, 9n]]);
  const read = async (time: number) => onchain.get(time) ?? 0n;
  assert.deepEqual(await guardReference(T, read), { time: T - 3 * ROUND_SECONDS, price: 7n });
  onchain.set(T - ROUND_SECONDS, 5n);
  assert.deepEqual(await guardReference(T, read), { time: T - ROUND_SECONDS, price: 5n });
  // Nothing in the last 30 minutes (a long outage): nothing to compare with.
  assert.equal(await guardReference(T, async () => 0n), null);
  const old = new Map<number, bigint>([[T - 7 * ROUND_SECONDS, 3n]]);
  assert.equal(await guardReference(T, async (time) => old.get(time) ?? 0n), null);
});

// Next contract version: Quick Rounds on BNB Chain and Base, each with its own operator key.
const otherChains = [
  { chainId: 42420, name: "Asset Chain", default: true, enabled: true, contracts: { quickRoundsBTC: "0x00000000000000000000000000000000000000a1" } },
  { chainId: 56, name: "BNB Smart Chain", default: false, enabled: true, contracts: { quickRoundsBTC: "0x00000000000000000000000000000000000000b1", quickRoundsGOLD: "0x00000000000000000000000000000000000000b2" } },
  { chainId: 8453, name: "Base", default: false, enabled: false, contracts: { quickRoundsBTC: "0x00000000000000000000000000000000000000c1" } },
  { chainId: 1, name: "No Quick Rounds", default: false, enabled: true, contracts: { marketManager: "0x00000000000000000000000000000000000000d1" } },
];

test("Quick Rounds on other chains: lists only enabled, non-default chains that have Quick Rounds contracts, each with its own key", () => {
  const listed = quickRoundsOnOtherChains(otherChains, { QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_56: " 0xkey " } as never);
  assert.deepEqual(listed, [{
    chainId: 56, name: "BNB Smart Chain", key: "0xkey",
    assets: [{ asset: "BTC", address: "0x00000000000000000000000000000000000000b1" }, { asset: "GOLD", address: "0x00000000000000000000000000000000000000b2" }],
  }]);
});

test("Quick Rounds on other chains: never borrows the default chain's operator key", () => {
  const listed = quickRoundsOnOtherChains(otherChains, { QUICK_ROUNDS_OPERATOR_PRIVATE_KEY: "0xdefault" } as never);
  assert.equal(listed[0].key, undefined);
});

test("big moves: the contract checks only the boundary just before, so an older reference needs a second exchange", async () => {
  const { referenceIsOlder, countAgreeing } = await import("./quickRoundsPrice.js");
  assert.equal(referenceIsOlder(T - 300, T), false);
  assert.equal(referenceIsOlder(T - 600, T), true);
  // Owner's report, 22 Dec 2026: Zcash from $602 to about $690 is a 14.6% move, too big for the 5% limit...
  assert.equal(priceJumpTooLarge(60_200_000_000n, 69_000_000_000n), true);
  // ...but Coinbase and Binance agree on it within 0.5%, so it is a real move.
  assert.equal(countAgreeing([69_000_000_000n, 69_050_000_000n], 69_000_000_000n), 2);
  // One exchange's glitch is not confirmed by the other.
  assert.equal(countAgreeing([69_000_000_000n, 60_250_000_000n], 69_000_000_000n), 1);
  // Mainnet: two of three agreeing is enough; one alone is not.
  assert.equal(countAgreeing([69_000_000_000n, 69_100_000_000n, 60_200_000_000n], 69_000_000_000n), 2);
  assert.equal(countAgreeing([69_000_000_000n, 78_000_000_000n, 60_200_000_000n], 69_000_000_000n), 1);
  assert.equal(countAgreeing([0n, 69_000_000_000n], 69_000_000_000n), 1);
});

test("quick rounds: a refused batch is retried one boundary at a time, so one bad price doesn't hold back the rest", async () => {
  const sent: number[][] = [];
  const send = async (batch: readonly number[]) => {
    sent.push([...batch]);
    if (batch.includes(2)) throw new Error("PriceOutOfRange");
    return true;
  };
  assert.deepEqual(await recordInBatchOrSingly([1, 2, 3], send), { recorded: [1, 3], refused: [2] });
  assert.deepEqual(sent, [[1, 2, 3], [1], [2], [3]]);
  assert.deepEqual(await recordInBatchOrSingly([1, 3], async () => true), { recorded: [1, 3], refused: [] });
  assert.deepEqual(await recordInBatchOrSingly([2], async () => false), { recorded: [], refused: [2] });
});
