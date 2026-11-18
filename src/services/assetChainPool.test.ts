import test from "node:test";
import assert from "node:assert/strict";
import { priceOfToken0InToken1, quoteVolume, readPoolMarketAt, type PoolReader } from "./assetChainPool.js";
import type { ChainReader } from "./assetChainTokens.js";

const SHALOM = "0xf20f989caf263c513f9183b4fed88f14fc04c8db";
const XRWA = "0x02afe9989d86a0357fbb238579fe035dc17bcab0";
const POOL = "0x4fc864de1c34c79db0f022c8acc3abb6254759ad";

test("pool price from sqrtPriceX96", () => {
  // price 0.01 token1 per token0 -> sqrt = 0.1
  const sqrt = BigInt(Math.round(0.1 * 2 ** 96));
  assert.ok(Math.abs(priceOfToken0InToken1(sqrt, 18, 18) - 0.01) < 1e-12);
});

test("volume counts each swap once on the quote side", () => {
  const e18 = 10n ** 18n;
  assert.equal(quoteVolume([{ amount0: -5n * e18, amount1: 100n * e18 }, { amount0: 2n * e18, amount1: -40n * e18 }], true, 18), 7);
});

test("market cap and volume in USD for the 24 hours ending at the observation time", async () => {
  const e18 = 10n ** 18n;
  const chain: ChainReader = {
    latestBlock: async () => 10_000n,
    blockTimestamp: async (block) => Number(block) * 10,
    tokenInfo: async (token) => token === SHALOM ? { name: "Shalom", symbol: "SHALOM", decimals: 18 } : { name: "xRWA", symbol: "xRWA", decimals: 18 },
    totalSupplyAt: async () => 1_000_000_000n * e18,
    countTransfers: async () => 0,
  };
  // SHALOM is token1 here, so the pool price is xRWA per SHALOM inverted: token0 (xRWA) priced at 100 SHALOM.
  const pools: PoolReader = {
    tokens: async () => ({ token0: XRWA, token1: SHALOM }),
    sqrtPriceX96At: async () => BigInt(Math.round(10 * 2 ** 96)),
    // One swap, at block 5000 (the window is split into several log requests).
    swaps: async (_pool, from, to) => from <= 5000n && 5000n <= to ? [{ amount0: 3000n * e18, amount1: -300_000n * e18 }] : [],
  };
  const reading = await readPoolMarketAt(chain, pools, {
    tokenAddress: SHALOM, poolAddress: POOL, tokenSymbol: "SHALOM", quoteUsd: 0.002, observationMs: 90_000 * 1000,
  });
  assert.ok(Math.abs(reading.price_in_quote - 0.01) < 1e-12);
  assert.ok(Math.abs(reading.market_cap_usd - 20_000) < 0.01, "1B x 0.01 xRWA x $0.002");
  assert.equal(reading.volume_24h_usd, 6, "3,000 xRWA traded x $0.002");
  await assert.rejects(readPoolMarketAt(chain, pools, { tokenAddress: SHALOM, poolAddress: POOL, tokenSymbol: "OTHER", quoteUsd: 1, observationMs: 90_000_000 }), /refusing/);
});
