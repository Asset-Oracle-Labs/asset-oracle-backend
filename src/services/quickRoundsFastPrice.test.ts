import { strict as assert } from "node:assert";
import test from "node:test";
import {
  binanceTradePrice, coinbaseTradePrice, fastBoundaries, priceGasLimit, isoMs, krakenTradePrice, lastTradeBefore, NoCandle, NotFinalYet,
  readFastQuickPrice, type Trade,
} from "./quickRoundsFastPrice.js";
import { SOURCE_BINANCE, SOURCE_COINBASE, SOURCE_MEDIAN } from "./quickRoundsPrice.js";

const T = 1_796_000_100; // a 5-minute boundary
const iso = (seconds: number, micro = "") => `${new Date(Math.floor(seconds) * 1000).toISOString().slice(0, 19)}${micro}Z`;
const trade = (ms: number, price: bigint, id: bigint): Trade => ({ ms, price, id });

test("fast boundaries: the newest boundary from 2 to 90 seconds after it, none otherwise", () => {
  assert.deepEqual(fastBoundaries(T + 1), []); // too soon: the previous boundary is 301 s old
  assert.deepEqual(fastBoundaries(T + 2), [T]);
  assert.deepEqual(fastBoundaries(T + 89), [T]);
  assert.deepEqual(fastBoundaries(T + 90), []); // the 1-minute candle reading takes over
});

test("a trade time keeps its microseconds: a trade just before the boundary never counts as after it", () => {
  assert.ok(Math.abs(isoMs(iso(T - 1, ".999600")) - ((T - 1) * 1000 + 999.6)) < 1e-3);
  assert.ok(Math.abs(isoMs(iso(T, ".000400")) - (T * 1000 + 0.4)) < 1e-3);
  assert.ok(isoMs(iso(T - 1, ".9999999")) < T * 1000);
  assert.ok(Number.isNaN(isoMs("yesterday")));
});

test("the last trade before the boundary counts only once a trade at or after it is seen", () => {
  const before = [trade((T - 5) * 1000, 100n, 1n), trade((T - 1) * 1000, 101n, 2n)];
  assert.throws(() => lastTradeBefore(before, T), NotFinalYet);
  assert.equal(lastTradeBefore([...before, trade(T * 1000, 999n, 3n)], T), 101n); // a trade exactly at T is after
  // Two trades in the same millisecond: the later id is the last one.
  assert.equal(lastTradeBefore([trade((T - 1) * 1000, 5n, 7n), trade((T - 1) * 1000, 6n, 8n), trade(T * 1000 + 1, 1n, 9n)], T), 6n);
  // Only trades after the boundary in the list so far: more are needed.
  assert.equal(lastTradeBefore([trade(T * 1000 + 1, 1n, 9n)], T), null);
  // A last trade older than a minute: the exchange has no candle for that minute.
  assert.throws(() => lastTradeBefore([trade((T - 61) * 1000, 1n, 1n), trade(T * 1000 + 5, 2n, 2n)], T, T - 60), NoCandle);
  // A quiet market: no trade after the boundary, but 5 seconds have passed, so the list is final.
  assert.equal(lastTradeBefore(before, T, T - 60, true), 101n);
});

test("Coinbase: newest trades first, older pages until one reaches before the boundary", async () => {
  const pages: Record<string, unknown> = {
    first: [{ trade_id: 30, price: "84130.00", time: iso(T + 1, ".5") }, { trade_id: 29, price: "84129.00", time: iso(T, ".000001") }],
    older: [{ trade_id: 28, price: "84128.50", time: iso(T - 1, ".999999") }, { trade_id: 27, price: "84000", time: iso(T - 30) }],
  };
  const seen: string[] = [];
  const price = await coinbaseTradePrice(T, "BTC", async (url) => {
    seen.push(url);
    return url.includes("after=29") ? pages.older : pages.first;
  });
  assert.equal(price, 8_412_850_000_000n);
  assert.equal(seen.length, 2);
  assert.match(seen[0]!, /products\/BTC-USD\/trades\?limit=1000$/);
  // No trade after the boundary yet: not final.
  await assert.rejects(coinbaseTradePrice(T, "BTC", async () => [{ trade_id: 5, price: "1", time: iso(T - 1) }]), NotFinalYet);
});

test("Binance: the first trade at or after the boundary, then the aggregate trade just before it", async () => {
  const price = await binanceTradePrice(T, "ETH", async (url) => {
    if (url.includes("startTime=")) {
      assert.match(url, new RegExp(`symbol=ETHUSDT&startTime=${T * 1000}&`));
      return [{ a: 501, p: "3000.10", T: T * 1000 + 40 }];
    }
    assert.match(url, /fromId=500&limit=1/);
    return [{ a: 500, p: "3000.05", T: (T - 2) * 1000 }];
  });
  assert.equal(price, 300_005_000_000n);
  await assert.rejects(binanceTradePrice(T, "ETH", async () => []), NotFinalYet);
});

test("Kraken: trades from a minute before, paged until one is at or after the boundary", async () => {
  const full = Array.from({ length: 1000 }, (_, i) => ["84000.0", "0.1", T - 59 + i * 0.05, "b", "l", "", i + 1]);
  const price = await krakenTradePrice(T, "BTC", async (url) => {
    if (url.includes(`since=${T - 60}&`)) return { error: [], result: { XXBTZUSD: full, last: "1796000090000000000" } };
    assert.match(url, /since=1796000090000000000/);
    return { error: [], result: { XXBTZUSD: [["84100.5", "0.2", T - 0.25, "s", "l", "", 1001], ["84101", "0.1", T + 0.5, "b", "m", "", 1002]], last: "x" } };
  });
  assert.equal(price, 8_410_050_000_000n);
  await assert.rejects(krakenTradePrice(T, "BTC", async () => ({ error: [], result: { XXBTZUSD: [["1", "1", T - 2, "b", "l", "", 1]], last: "1" } })), NotFinalYet);
});

/** A fake set of exchanges: each answers with a final price unless left out. */
function exchanges(prices: { coinbase?: string; binance?: string; kraken?: string }) {
  return async (url: string): Promise<unknown> => {
    if (url.includes("coinbase")) return prices.coinbase ? [{ trade_id: 2, price: "1", time: iso(T + 1) }, { trade_id: 1, price: prices.coinbase, time: iso(T - 1) }] : [];
    if (url.includes("binance")) {
      if (!prices.binance) return [];
      return url.includes("startTime=") ? [{ a: 11, p: "1", T: T * 1000 + 5 }] : [{ a: 10, p: prices.binance, T: (T - 1) * 1000 }];
    }
    return { error: [], result: { PAIR: prices.kraken ? [[prices.kraken, "1", T - 1, "b", "l", "", 1], ["1", "1", T + 1, "b", "l", "", 2]] : [], last: "1" } };
  };
}

test("mainnet: the middle of Coinbase, Binance and Kraken, and only when all three are final", async () => {
  const reading = await readFastQuickPrice(T, "BTC", true, exchanges({ coinbase: "100", binance: "102", kraken: "101" }), T + 2);
  assert.equal(reading.price, 10_100_000_000n);
  assert.equal(reading.source, SOURCE_MEDIAN);
  assert.equal(reading.time, T);
  // Two answers would be enough for the candle reading, but a fast price waits for all three, so it never differs from it.
  await assert.rejects(readFastQuickPrice(T, "BTC", true, exchanges({ coinbase: "100", binance: "102" }), T + 2), NotFinalYet);
});

test("testnet: Coinbase, as the testnet contract takes one source", async () => {
  const reading = await readFastQuickPrice(T, "SOL", false, exchanges({ coinbase: "190.25" }), T + 2);
  assert.equal(reading.price, 19_025_000_000n);
  assert.equal(reading.source, SOURCE_COINBASE);
});

/** Pi's three exchanges. Each entry: [seconds from T, price][], newest last; undefined leaves the exchange empty. */
function piExchanges(trades: { kraken?: Array<[number, string]>; okx?: Array<[number, string]>; bitget?: Array<[number, string]> }) {
  const seen: string[] = [];
  const fetch = async (url: string): Promise<unknown> => {
    seen.push(url);
    if (url.includes("okx.com")) return { code: "0", data: (trades.okx ?? []).map(([at, px], i) => ({ tradeId: String(i + 1), px, ts: String((T + at) * 1000) })).reverse() };
    if (url.includes("bitget.com")) return { code: "00000", data: (trades.bitget ?? []).map(([at, price], i) => ({ tradeId: String(i + 1), price, ts: String((T + at) * 1000) })).reverse() };
    return { error: [], result: { PIUSD: (trades.kraken ?? []).map(([at, px], i) => [px, "1", T + at, "b", "l", "", i + 1]), last: "1" } };
  };
  return { fetch, seen };
}

test("Pi: the middle of Kraken, OKX and Bitget from their trades, on both networks, once all three are final", async () => {
  const all = piExchanges({ kraken: [[-30, "0.0549"], [3, "0.0551"]], okx: [[-2, "0.0548"], [1, "0.0552"]], bitget: [[-5, "0.0550"], [2, "0.0553"]] });
  for (const mainnet of [false, true]) {
    const reading = await readFastQuickPrice(T, "PI", mainnet, all.fetch, T + 4);
    assert.equal(reading.price, 5_490_000n); // middle of 0.0549, 0.0548, 0.0550
    assert.equal(reading.source, SOURCE_MEDIAN);
  }
  assert.ok(all.seen.some((url) => url.includes("okx.com/api/v5/market/trades?instId=PI-USDT")));
  assert.ok(all.seen.some((url) => url.includes("api.bitget.com/api/v2/spot/market/fills?symbol=PIUSDT")));
  assert.ok(all.seen.some((url) => url.includes(`Trades?pair=PIUSD&since=${T - 3600}`)));
  // One exchange not final yet: the boundary waits (two would be enough for the candle reading, never for a fast price).
  const okxQuiet = piExchanges({ kraken: [[-30, "0.0549"], [3, "0.0551"]], okx: [[-2, "0.0548"]], bitget: [[-5, "0.0550"], [2, "0.0553"]] });
  await assert.rejects(readFastQuickPrice(T, "PI", false, okxQuiet.fetch, T + 4), NotFinalYet);
});

test("Pi: quiet for 10 seconds counts as final; Kraken and Bitget keep their last price for a quiet minute, OKX doesn't", async () => {
  // Kraken last traded 20 minutes ago and Bitget 3 minutes ago, nothing since: their candles repeat that price.
  const quiet = piExchanges({ kraken: [[-1200, "0.0549"]], okx: [[-2, "0.0548"]], bitget: [[-180, "0.0550"]] });
  await assert.rejects(readFastQuickPrice(T, "PI", false, quiet.fetch, T + 9), NotFinalYet); // OKX shows trades up to 5 s late
  assert.equal((await readFastQuickPrice(T, "PI", false, quiet.fetch, T + 10)).price, 5_490_000n);
  // OKX with no trade in the minute before: whether OKX keeps a candle then isn't known, so the candle reading decides.
  const okxOld = piExchanges({ kraken: [[-1200, "0.0549"]], okx: [[-61, "0.0548"]], bitget: [[-180, "0.0550"]] });
  await assert.rejects(readFastQuickPrice(T, "PI", false, okxOld.fetch, T + 20), NotFinalYet);
  // An exchange with no trade before the boundary at all in its list: waits.
  const bitgetShort = piExchanges({ kraken: [[-1200, "0.0549"]], okx: [[-2, "0.0548"]], bitget: [[1, "0.0550"]] });
  await assert.rejects(readFastQuickPrice(T, "PI", false, bitgetShort.fetch, T + 20), NotFinalYet);
});

test("quiet markets (Gold, BNB on Coinbase): final 5 seconds after the boundary with no trade since", async () => {
  // Coinbase: the newest trade is 20 s before the boundary and nothing has traded since.
  const quietCoinbase = async () => [{ trade_id: 9, price: "2650.5", time: iso(T - 20) }];
  await assert.rejects(coinbaseTradePrice(T, "GOLD", quietCoinbase, false), NotFinalYet);
  assert.equal(await coinbaseTradePrice(T, "GOLD", quietCoinbase, true), 265_050_000_000n);
  // Binance: nothing at or after the boundary, so the newest trade is the last one before it.
  const quietBinance = async (url: string) => (url.includes("startTime=") ? [] : [{ a: 77, p: "640.10", T: (T - 3) * 1000 }]);
  await assert.rejects(binanceTradePrice(T, "BNB", quietBinance, false), NotFinalYet);
  assert.equal(await binanceTradePrice(T, "BNB", quietBinance, true), 64_010_000_000n);
  // Kraken: the whole list since a minute before is read.
  const quietKraken = async () => ({ error: [], result: { BNBUSD: [["641.00", "1", T - 30, "b", "l", "", 5]], last: "1" } });
  await assert.rejects(krakenTradePrice(T, "BNB", quietKraken, false), NotFinalYet);
  assert.equal(await krakenTradePrice(T, "BNB", quietKraken, true), 64_100_000_000n);
});

test("Coinbase with no trade in the last minute: testnet uses Binance, mainnet the other two, as the candle reading does", async () => {
  const noCoinbaseCandle = (prices: { binance: string; kraken?: string }) => async (url: string): Promise<unknown> => {
    if (url.includes("coinbase")) return [{ trade_id: 2, price: "1", time: iso(T + 1) }, { trade_id: 1, price: "1", time: iso(T - 90) }];
    return exchanges({ binance: prices.binance, kraken: prices.kraken })(url);
  };
  const testnet = await readFastQuickPrice(T, "GOLD", false, noCoinbaseCandle({ binance: "2650" }), T + 2);
  assert.equal(testnet.price, 265_000_000_000n);
  assert.equal(testnet.source, SOURCE_BINANCE);
  const mainnet = await readFastQuickPrice(T, "GOLD", true, noCoinbaseCandle({ binance: "2650", kraken: "2652" }), T + 2);
  assert.equal(mainnet.price, 265_100_000_000n);
  assert.equal(mainnet.source, SOURCE_MEDIAN);
  // The other two must both be final.
  await assert.rejects(readFastQuickPrice(T, "GOLD", true, noCoinbaseCandle({ binance: "2650" }), T + 2), NotFinalYet);
});

test("the given gas leaves room for every price in a batch (one price used about 53,500 on testnet)", () => {
  assert.equal(priceGasLimit(1), 120_000n);
  assert.equal(priceGasLimit(3), 240_000n);
  assert.ok(priceGasLimit(1) > 53_541n * 2n);
  assert.equal(priceGasLimit(0), 120_000n);
});
