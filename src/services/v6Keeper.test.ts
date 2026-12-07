import { strict as assert } from "node:assert";
import test from "node:test";
import { keeperAddresses, ordersToClose, parlaysToAdvance, type MarketState } from "./v6Keeper.js";

const markets = new Map<string, MarketState>([
  ["1", { status: 0, closeTime: 1_000n }], // open
  ["2", { status: 3, closeTime: 500n }], // settled
  ["3", { status: 5, closeTime: 500n }], // cancelled
  ["4", { status: 1, closeTime: 500n }], // closed, not decided
]);

test("parlays move on only when the current pick's market is over", () => {
  const ids = parlaysToAdvance([
    { id: 1n, done: false, currentMarketId: 1n },
    { id: 2n, done: false, currentMarketId: 2n },
    { id: 3n, done: false, currentMarketId: 3n },
    { id: 4n, done: false, currentMarketId: 4n },
    { id: 5n, done: true, currentMarketId: 2n },
  ], markets);
  assert.deepEqual(ids, [2n, 3n]);
});

test("only ended buy orders that still hold money are closed", () => {
  const maker = "0x00000000000000000000000000000000000000a1";
  const ids = ordersToClose([
    { id: 1n, maker, marketId: 1n, isSell: false, deposit: 5n }, // open market, before close
    { id: 2n, maker, marketId: 4n, isSell: false, deposit: 5n }, // closed market
    { id: 3n, maker, marketId: 4n, isSell: true, deposit: 0n }, // sell order: nothing held
    { id: 4n, maker, marketId: 2n, isSell: false, deposit: 0n }, // nothing left
    { id: 5n, maker: "0x0000000000000000000000000000000000000000", marketId: 2n, isSell: false, deposit: 5n },
  ], markets, 900n);
  assert.deepEqual(ids, [2n]);
  assert.deepEqual(ordersToClose([{ id: 6n, maker, marketId: 1n, isSell: false, deposit: 5n }], markets, 1_000n), [6n]);
});

test("the keeper is mainnet only and off until the addresses are set", () => {
  const env = { PARLAY_ADDRESS: "0x00000000000000000000000000000000000000b2", POSITION_EXCHANGE_ADDRESS: "nope" };
  assert.deepEqual(keeperAddresses(env, "testnet"), { parlay: null, exchange: null });
  assert.deepEqual(keeperAddresses(env, "mainnet"), { parlay: "0x00000000000000000000000000000000000000b2", exchange: null });
});
