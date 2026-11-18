import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";
import { blockAtOrBefore, formatUnits, viemChainReader, type ChainReader } from "./assetChainTokens.js";

/**
 * Market cap and 24-hour trading volume, in USD, for an Asset Chain token that trades in a Uniswap V3 pool
 * (first used for SHALOM, whose pool pairs it with xRWA). Everything is read on-chain at the observation time:
 *
 * - price: the pool's sqrtPriceX96 at the last block at or before the observation time, giving the token's price in
 *   the pool's other (quote) token, times that quote token's USD price from CoinGecko at the same time;
 * - market cap: that USD price times the token's total supply at the same block;
 * - 24-hour volume: every Swap in the pool during the 24 hours before the observation time, measured on the quote side
 *   and converted to USD at the same quote price.
 *
 * Anyone can repeat the lookup and get the same numbers, because the window is fixed by block numbers.
 */
const SWAP_EVENT =
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)";
const WINDOW_SECONDS = 24 * 3600;
const CONFIRMATION_BLOCKS = 5n;
const MAX_LOG_CHUNK = 5000n;
const MIN_LOG_CHUNK = 100n;
const MAX_LOG_REQUESTS = 400;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const ASSET_CHAIN_POOL_METRICS = ["market_cap_usd", "volume_24h_usd", "price_usd"] as const;

/** The pool reads this module needs, on top of the token reads. Tests replace it with a fake pool. */
export type PoolReader = {
  tokens(pool: string): Promise<{ token0: string; token1: string }>;
  sqrtPriceX96At(pool: string, block: bigint): Promise<bigint>;
  /** Every Swap's (amount0, amount1) in the block range, both ends included. */
  swaps(pool: string, fromBlock: bigint, toBlock: bigint): Promise<Array<{ amount0: bigint; amount1: bigint }>>;
};

export async function viemPoolReader(rpcUrl = process.env.ASSET_CHAIN_MAINNET_RPC_URL?.trim() || "https://mainnet-rpc.assetchain.org"): Promise<PoolReader> {
  const { createPublicClient, http, parseAbi, parseAbiItem } = await import("viem");
  const poolAbi = parseAbi([
    "function token0() view returns (address)",
    "function token1() view returns (address)",
    "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  ]);
  const swapEvent = parseAbiItem(SWAP_EVENT);
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 20_000, retryCount: 2 }) });
  const at = (pool: string) => pool as `0x${string}`;
  return {
    tokens: async (pool) => {
      const [token0, token1] = await Promise.all([
        client.readContract({ address: at(pool), abi: poolAbi, functionName: "token0" }),
        client.readContract({ address: at(pool), abi: poolAbi, functionName: "token1" }),
      ]);
      return { token0: token0.toLowerCase(), token1: token1.toLowerCase() };
    },
    sqrtPriceX96At: async (pool, block) =>
      (await client.readContract({ address: at(pool), abi: poolAbi, functionName: "slot0", blockNumber: block }))[0],
    swaps: async (pool, fromBlock, toBlock) =>
      (await client.getLogs({ address: at(pool), event: swapEvent, fromBlock, toBlock }))
        .map((log) => ({ amount0: log.args.amount0 ?? 0n, amount1: log.args.amount1 ?? 0n })),
  };
}

/** Pure: the price of token0 in token1 from a sqrtPriceX96, adjusted for both tokens' decimals. */
export function priceOfToken0InToken1(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  const ratio = Number(sqrtPriceX96) / 2 ** 96;
  return ratio * ratio * 10 ** (decimals0 - decimals1);
}

/** Pure: the total quote-side amount traded, in whole quote tokens. Each swap moves the quote token once. */
export function quoteVolume(swaps: ReadonlyArray<{ amount0: bigint; amount1: bigint }>, quoteIsToken0: boolean, quoteDecimals: number): number {
  let total = 0n;
  for (const swap of swaps) {
    const amount = quoteIsToken0 ? swap.amount0 : swap.amount1;
    total += amount < 0n ? -amount : amount;
  }
  return Number(formatUnits(total, quoteDecimals));
}

async function swapsInRange(reader: PoolReader, pool: string, fromBlock: bigint, toBlock: bigint) {
  let requests = 0;
  async function collect(from: bigint, to: bigint, chunk: bigint): Promise<Array<{ amount0: bigint; amount1: bigint }>> {
    const all: Array<{ amount0: bigint; amount1: bigint }> = [];
    for (let start = from; start <= to; start += chunk) {
      const end = start + chunk - 1n < to ? start + chunk - 1n : to;
      if (++requests > MAX_LOG_REQUESTS) throw new Error("The swap window needs too many log requests; try again later.");
      try {
        all.push(...await reader.swaps(pool, start, end));
      } catch (error) {
        if (chunk <= MIN_LOG_CHUNK) throw error;
        all.push(...await collect(start, end, chunk / 4n));
      }
    }
    return all;
  }
  return fromBlock > toBlock ? [] : collect(fromBlock, toBlock, MAX_LOG_CHUNK);
}

export type AssetChainPoolReading = {
  token: { address: string; symbol: string; decimals: number };
  pool: { address: string; quote_token: string; quote_symbol: string; quote_usd: number };
  price_in_quote: number;
  price_usd: number;
  total_supply: number;
  market_cap_usd: number;
  volume_24h_quote: number;
  volume_24h_usd: number;
  swaps_24h: number;
  window: { start_block: string; end_block: string; end_time: string };
  requested_observation_time: string;
};

/** Market cap and 24-hour volume of one token for the 24 hours ending at the observation time. */
export async function readPoolMarketAt(
  chain: ChainReader,
  poolReader: PoolReader,
  input: { tokenAddress: string; poolAddress: string; tokenSymbol?: string; quoteUsd: number; observationMs: number },
): Promise<AssetChainPoolReading> {
  if (!ADDRESS.test(input.tokenAddress) || !ADDRESS.test(input.poolAddress)) throw new Error("Invalid token or pool address.");
  if (!Number.isFinite(input.quoteUsd) || input.quoteUsd <= 0) throw new Error("A positive USD price for the pool's quote token is required.");
  const token = input.tokenAddress.toLowerCase();
  const pool = input.poolAddress.toLowerCase();
  const { token0, token1 } = await poolReader.tokens(pool);
  if (token0 !== token && token1 !== token) throw new Error(`The pool ${pool} does not trade ${token}; refusing to use it.`);
  const tokenIs0 = token0 === token;
  const quote = tokenIs0 ? token1 : token0;
  const [info, quoteInfo] = await Promise.all([chain.tokenInfo(token), chain.tokenInfo(quote)]);
  if (input.tokenSymbol && info.symbol.trim().toLowerCase() !== input.tokenSymbol.trim().toLowerCase()) {
    throw new Error(`The contract ${token} reports the symbol ${info.symbol}, not ${input.tokenSymbol}; refusing to use it.`);
  }

  const latest = await chain.latestBlock();
  const safeHead = latest > CONFIRMATION_BLOCKS ? latest - CONFIRMATION_BLOCKS : 0n;
  const observationSeconds = Math.floor(input.observationMs / 1000);
  if ((await chain.blockTimestamp(safeHead)) < observationSeconds) throw new Error("The observation time is too recent to be confirmed on-chain yet.");
  const endBlock = await blockAtOrBefore(chain, observationSeconds, safeHead);
  const startBlock = (await blockAtOrBefore(chain, observationSeconds - WINDOW_SECONDS, endBlock)) + 1n;

  const [sqrtPrice, supplyRaw, swaps, endTime] = await Promise.all([
    poolReader.sqrtPriceX96At(pool, endBlock),
    chain.totalSupplyAt(token, endBlock),
    swapsInRange(poolReader, pool, startBlock, endBlock),
    chain.blockTimestamp(endBlock),
  ]);
  const price0in1 = priceOfToken0InToken1(sqrtPrice, tokenIs0 ? info.decimals : quoteInfo.decimals, tokenIs0 ? quoteInfo.decimals : info.decimals);
  const priceInQuote = tokenIs0 ? price0in1 : price0in1 > 0 ? 1 / price0in1 : 0;
  if (!Number.isFinite(priceInQuote) || priceInQuote <= 0) throw new Error("The pool has no usable price at the observation time.");
  const priceUsd = priceInQuote * input.quoteUsd;
  const totalSupply = Number(formatUnits(supplyRaw, info.decimals));
  const volumeQuote = quoteVolume(swaps, !tokenIs0, quoteInfo.decimals);
  return {
    token: { address: token, symbol: info.symbol, decimals: info.decimals },
    pool: { address: pool, quote_token: quote, quote_symbol: quoteInfo.symbol, quote_usd: input.quoteUsd },
    price_in_quote: priceInQuote,
    price_usd: priceUsd,
    total_supply: totalSupply,
    market_cap_usd: Number((priceUsd * totalSupply).toFixed(2)),
    volume_24h_quote: volumeQuote,
    volume_24h_usd: Number((volumeQuote * input.quoteUsd).toFixed(2)),
    swaps_24h: swaps.length,
    window: { start_block: startBlock.toString(), end_block: endBlock.toString(), end_time: new Date(endTime * 1000).toISOString() },
    requested_observation_time: new Date(input.observationMs).toISOString(),
  };
}

export async function assetChainPoolEvidence(input: {
  tokenAddress: string; poolAddress: string; tokenSymbol?: string; quoteUsd: number; observationMs: number;
}): Promise<DataSourceResult<AssetChainPoolReading>> {
  const data = await readPoolMarketAt(await viemChainReader(), await viemPoolReader(), input);
  return {
    provider: "assetchain",
    sourceUrl: `https://scan.assetchain.org/address/${data.pool.address}`,
    retrievedAt: new Date().toISOString(),
    contentHash: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
    data,
  };
}
