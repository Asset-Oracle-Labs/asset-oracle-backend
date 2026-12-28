import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, test } from "node:test";
import express from "express";
import { coinbaseFirstKlines, coinbaseKlines, createQuickRoundsCandlesRouter, groupKlines, krakenKlines, middleKlines, okxKlines, servedAsset, settleAsset, type Kline } from "./quickRoundsCandles.js";

const NOW = 1_800_000_000_000; // ms, a whole minute
const asked: string[] = [];
let okxDown = false;
const fakeFetch = async (url: string): Promise<unknown> => {
  asked.push(url);
  if (url.includes("okx.com")) {
    if (okxDown) throw new Error("HTTP 503");
    return { code: "0", data: [[String(NOW - 60_000), "0.21", "0.22", "0.20", "0.215", "1"], [String(NOW - 120_000), "0.20", "0.21", "0.20", "0.21", "1"]] };
  }
  if (url.includes("bitget.com")) throw new Error("HTTP 500");
  return { error: [], result: { PIUSD: [[(NOW - 120_000) / 1000, "0.2", "0.21", "0.2", "0.208", "0", "1", 1]], last: 1 } };
};

const app = express();
app.use("/api/quick-rounds/candles", createQuickRoundsCandlesRouter(fakeFetch, () => NOW));
const server = createServer(app);
let base = "";
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}/api/quick-rounds/candles`;
});
after(() => server.close());

test("only coins that Coinbase and Binance don't list are served", async () => {
  assert.equal(servedAsset("pi"), "PI");
  assert.equal(servedAsset("BTC"), null);
  assert.equal((await fetch(`${base}?asset=BTC`)).status, 400);
});

test("the chart comes from OKX, oldest first, in Binance's shape", async () => {
  const response = await fetch(`${base}?asset=PI&step=60`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-price-source"), "OKX");
  assert.deepEqual(await response.json(), [[NOW - 120_000, "0.20", "0.21", "0.20", "0.21"], [NOW - 60_000, "0.21", "0.22", "0.20", "0.215"]]);
});

test("one minute's candle falls back to Kraken when OKX and Bitget fail", async () => {
  okxDown = true;
  try {
    const minute = (NOW - 120_000) / 1000;
    const response = await fetch(`${base}?asset=PI&at=${minute}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-price-source"), "Kraken");
    assert.deepEqual(await response.json(), [[minute * 1000, "0.2", "0.21", "0.2", "0.208"]]);
    assert.equal((await fetch(`${base}?asset=PI&at=${minute + 1}`)).status, 400);
  } finally {
    okxDown = false;
  }
});

test("parsers drop broken rows", () => {
  assert.deepEqual(okxKlines({ code: "0", data: [["x", "1", "1", "1", "1"], ["60000", "1", "2", "0.5", "1.5"]] }), [[60000, "1", "2", "0.5", "1.5"]]);
  assert.throws(() => krakenKlines({ error: ["EQuery:Unknown asset pair"] }), /unexpected/);
});

// ---- the settlement chart: the same price that settles the rounds
const M = NOW - 60_000; // a minute's start, ms
test("settlement chart, mainnet rule: the middle of three exchanges, the average of two that agree, nothing from one", () => {
  const coinbase: Kline[] = [[M, "100", "103", "99", "101"], [M + 60_000, "101", "101", "101", "101"]];
  const binance: Kline[] = [[M, "100.5", "102", "99.5", "100"], [M + 60_000, "101", "102", "100", "101.2"], [M + 120_000, "1", "1", "1", "1"]];
  const kraken: Kline[] = [[M, "100", "104", "98", "102"]];
  assert.deepEqual(middleKlines([coinbase, binance, kraken]), [
    [M, "100.00000000", "103.00000000", "99.00000000", "101.00000000"],
    [M + 60_000, "101.00000000", "101.50000000", "100.50000000", "101.10000000"],
  ]);
  // Two closes more than 0.5% apart: the bot records no price, so the chart has no candle for that minute.
  assert.deepEqual(middleKlines([[[M, "100", "100", "100", "100"]], [[M, "101", "101", "101", "101"]]]), []);
});

test("settlement chart, testnet rule: Coinbase, and Binance only for a minute Coinbase left out", () => {
  const coinbase: Kline[] = [[M, "1", "1", "1", "10"]];
  const binance: Kline[] = [[M, "2", "2", "2", "20"], [M + 60_000, "3", "3", "3", "30"]];
  assert.deepEqual(coinbaseFirstKlines(coinbase, binance).map((row) => row[4]), ["10", "30"]);
});

test("settlement chart: five-minute candles end on the close of the minute that ends the round", () => {
  const start = 1_800_000_000_000; // divisible by 300 000
  const minutes: Kline[] = [0, 1, 2, 3, 4, 5].map((i) => [start + i * 60_000, String(10 + i), String(20 + i), String(i === 2 ? 1 : 5 + i), String(11 + i)]);
  assert.deepEqual(groupKlines(minutes, 300), [[start, "10", "24", "1", "15"], [start + 300_000, "15", "25", "10", "16"]]);
  assert.deepEqual(coinbaseKlines([[M / 1000, "1", "3", "2", "2.5", "9"]]), [[M, "2", "3", "1", "2.5"]]);
  assert.equal(settleAsset("btc"), "BTC");
  assert.equal(settleAsset("doge"), null);
});

test("settlement chart over HTTP: every coin, mainnet reads Coinbase, Binance and Kraken", async () => {
  const seen: string[] = [];
  const fake = async (url: string): Promise<unknown> => {
    seen.push(url);
    if (url.includes("coinbase.com")) return [[M / 1000, "99", "102", "100", "101", "1"]];
    if (url.includes("binance.vision")) return [[M, "100", "102", "99", "100.9", "1"]];
    return { error: [], result: { XXBTZUSD: [[M / 1000, "100", "102", "99", "101.1", "0", "1", 1]], last: 1 } };
  };
  const app = express();
  app.use("/c", createQuickRoundsCandlesRouter(fake, () => NOW, true));
  const own = createServer(app);
  own.listen(0, "127.0.0.1");
  await once(own, "listening");
  try {
    const address = own.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const response = await fetch(`http://127.0.0.1:${address.port}/c/settle?asset=BTC&step=60`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-price-source"), "middle of Coinbase, Binance and Kraken");
    assert.deepEqual(await response.json(), [[M, "100.00000000", "102.00000000", "99.00000000", "101.00000000"]]);
    assert.equal(seen.length, 3);
    // Read again within 2 seconds: shared, the exchanges aren't asked again.
    await fetch(`http://127.0.0.1:${address.port}/c/settle?asset=BTC&step=300`);
    assert.equal(seen.length, 3);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/c/settle?asset=NOPE`)).status, 400);
  } finally {
    own.close();
  }
});
