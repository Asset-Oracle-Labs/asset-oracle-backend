import { strict as assert } from "node:assert";
import test from "node:test";
import { blockAtOrBefore, countTransfersInRange, fetchAssetChainSpots, readTokenAt, type ChainReader } from "./assetChainTokens.js";

const TOKEN = "0x02afe9989D86a0357fbb238579FE035dc17BcAB0";
const T0 = 1_700_000_000; // block 0 time; one block every 2 seconds

/** A fake chain: block n is at T0 + 2n, and a Transfer happens every 100 blocks. */
function fakeChain(head = 200_000n, options: { maxRange?: bigint; symbol?: string } = {}): ChainReader & { logRequests: number } {
  const chain = {
    logRequests: 0,
    latestBlock: async () => head,
    blockTimestamp: async (block: bigint) => T0 + Number(block) * 2,
    tokenInfo: async () => ({ name: "Xend RWA", symbol: options.symbol ?? "XEND", decimals: 6 }),
    totalSupplyAt: async () => 5_000_000_000_000n,
    countTransfers: async (_token: string, from: bigint, to: bigint) => {
      chain.logRequests++;
      if (options.maxRange && to - from + 1n > options.maxRange) throw new Error("range too large");
      return Number(to / 100n - (from - 1n) / 100n);
    },
  };
  return chain;
}

test("finds the last block at or before a time", async () => {
  const chain = fakeChain();
  assert.equal(await blockAtOrBefore(chain, T0 + 2 * 150_000 + 1, 200_000n), 150_000n);
  assert.equal(await blockAtOrBefore(chain, T0 + 2 * 150_000, 200_000n), 150_000n);
  assert.equal(await blockAtOrBefore(chain, T0 + 999_999_999, 200_000n), 200_000n);
  assert.equal(await blockAtOrBefore(chain, T0, 200_000n), 0n);
  await assert.rejects(blockAtOrBefore(chain, T0 - 10, 200_000n), /before the first block/);
});

test("counts transfers over a window and splits ranges the RPC refuses", async () => {
  const plain = fakeChain();
  assert.equal(await countTransfersInRange(plain, TOKEN, 1n, 10_000n), 100);
  const limited = fakeChain(200_000n, { maxRange: 1000n });
  assert.equal(await countTransfersInRange(limited, TOKEN, 1n, 10_000n), 100);
  assert.ok(limited.logRequests > plain.logRequests);
});

test("reads a token for the 24 hours ending at the observation time", async () => {
  const chain = fakeChain();
  const observation = (T0 + 2 * 150_000) * 1000;
  const reading = await readTokenAt(chain, TOKEN, observation);
  assert.equal(reading.token.symbol, "XEND");
  assert.equal(reading.token.address, TOKEN.toLowerCase());
  assert.equal(reading.window.end_block, "150000");
  // 24 hours = 43,200 blocks, so the window starts at block 106,801 and holds 432 transfers.
  assert.equal(reading.window.start_block, "106801");
  assert.equal(reading.transfers_24h, 432);
  assert.equal(reading.total_supply, 5_000_000);
});

test("the same observation time always gives the same answer", async () => {
  const observation = (T0 + 2 * 150_000) * 1000;
  const a = await readTokenAt(fakeChain(200_000n), TOKEN, observation);
  const b = await readTokenAt(fakeChain(250_000n), TOKEN, observation);
  assert.deepEqual(a, b);
});

test("refuses a moment that is not confirmed yet, a wrong symbol and a bad address", async () => {
  const chain = fakeChain();
  await assert.rejects(readTokenAt(chain, TOKEN, (T0 + 2 * 200_000) * 1000), /too recent/);
  await assert.rejects(readTokenAt(fakeChain(200_000n, { symbol: "OTHER" }), TOKEN, (T0 + 2 * 150_000) * 1000, "XEND"), /not XEND/);
  await assert.rejects(readTokenAt(chain, "0x123", 1), /Invalid token address/);
});

test("spots: templates for one token share a lookup, and an unreadable token is skipped", async () => {
  const chain = fakeChain();
  const now = (T0 + 2 * 150_000) * 1000 + 60_000;
  const spots = await fetchAssetChainSpots([
    { id: "xend-transfers", metric: "transfers_24h", tokenAddress: TOKEN },
    { id: "xend-supply", metric: "total_supply", tokenAddress: TOKEN },
    { id: "bad-symbol", metric: "transfers_24h", tokenAddress: TOKEN, tokenSymbol: "NOPE" },
  ], chain, now);
  assert.equal(spots.get("xend-transfers"), 432);
  assert.equal(spots.get("xend-supply"), 5_000_000);
  assert.equal(spots.has("bad-symbol"), false);
});

test("amounts are scaled by the token's decimals", async () => {
  const { formatUnits } = await import("./assetChainTokens.js");
  assert.equal(formatUnits(5_000_000_000_000n, 6), "5000000");
  assert.equal(formatUnits(1_500_000n, 6), "1.5");
  assert.equal(formatUnits(7n, 6), "0.000007");
  assert.equal(formatUnits(42n, 0), "42");
});
