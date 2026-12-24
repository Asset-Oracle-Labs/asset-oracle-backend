import { strict as assert } from "node:assert";
import test from "node:test";
import { describeCalls, processName, utcDay } from "./providerCallCounter.js";

test("the day is the UTC day", () => {
  assert.equal(utcDay(new Date("2026-12-24T23:30:00Z")), "2026-12-24");
  assert.equal(utcDay(new Date("2026-12-25T00:10:00+01:00")), "2026-12-24");
});

test("the caller is the worker's file name, or server for the website's server", () => {
  assert.equal(processName(["node", "/app/dist/workers/marketEvidenceWorker.js"]), "marketEvidenceWorker");
  assert.equal(processName(["node", "/app/dist/server.js"]), "server");
  assert.equal(processName(["node", "/app/dist/serverWithBot.js"]), "server");
  assert.equal(processName(["node"]), "server");
});

test("a day's calls read as one line with the total first", () => {
  const line = describeCalls("CoinGecko", [{ caller: "server:chart", calls: 5 }, { caller: "dataFeedWorker:data-feeds", calls: 2 }]);
  assert.match(line, /^CoinGecko calls today \((testnet|mainnet), UTC\): 7 \(server:chart 5, dataFeedWorker:data-feeds 2\)$/);
  assert.match(describeCalls("CoinGecko", []), /: 0$/);
});
