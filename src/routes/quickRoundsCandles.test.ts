import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, test } from "node:test";
import express from "express";
import { createQuickRoundsCandlesRouter, krakenKlines, okxKlines, servedAsset } from "./quickRoundsCandles.js";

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
