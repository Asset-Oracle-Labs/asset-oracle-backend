import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * Asset Chain token markets: facts about a token that anyone can check on-chain (how many transfers it had in
 * the 24 hours before a moment, its total supply). The chain is read through the mainnet RPC, read-only, whatever
 * network the rest of the service runs on, so mainnet tokens can be used while the platform is still on testnet.
 *
 * The 24-hour window is fixed by block numbers (the last block at or before the observation time, and the last
 * block at or before 24 hours earlier), so a validator who repeats the lookup gets the same number.
 */
const TRANSFER_EVENT = "event Transfer(address indexed from, address indexed to, uint256 value)";
const DEFAULT_RPC = "https://mainnet-rpc.assetchain.org";
const WINDOW_SECONDS = 24 * 3600;
/** The observation must be this many blocks behind the head, so a reorganisation cannot change the answer. */
const CONFIRMATION_BLOCKS = 5n;
const MAX_LOG_CHUNK = 5000n;
const MIN_LOG_CHUNK = 100n;
const MAX_LOG_REQUESTS = 400;

const ERC20_ABI_TEXT = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
] as const;

/** A whole-token amount from an integer amount with `decimals` decimal places. */
export function formatUnits(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** The few chain reads this module needs. Tests replace it with a fake chain. */
export type ChainReader = {
  latestBlock(): Promise<bigint>;
  /** Unix seconds. */
  blockTimestamp(block: bigint): Promise<number>;
  tokenInfo(token: string): Promise<{ name: string; symbol: string; decimals: number }>;
  totalSupplyAt(token: string, block: bigint): Promise<bigint>;
  /** Number of ERC-20 Transfer events from this contract in the block range, both ends included. */
  countTransfers(token: string, fromBlock: bigint, toBlock: bigint): Promise<number>;
};

/** viem is loaded only when the chain is actually read. */
export async function viemChainReader(rpcUrl = process.env.ASSET_CHAIN_MAINNET_RPC_URL?.trim() || DEFAULT_RPC): Promise<ChainReader> {
  const { createPublicClient, http, parseAbi, parseAbiItem } = await import("viem");
  const erc20Abi = parseAbi(ERC20_ABI_TEXT);
  const transferEvent = parseAbiItem(TRANSFER_EVENT);
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 20_000, retryCount: 2 }) });
  const address = (token: string) => token as `0x${string}`;
  return {
    latestBlock: () => client.getBlockNumber(),
    blockTimestamp: async (block) => Number((await client.getBlock({ blockNumber: block })).timestamp),
    tokenInfo: async (token) => {
      const [name, symbol, decimals] = await Promise.all([
        client.readContract({ address: address(token), abi: erc20Abi, functionName: "name" }),
        client.readContract({ address: address(token), abi: erc20Abi, functionName: "symbol" }),
        client.readContract({ address: address(token), abi: erc20Abi, functionName: "decimals" }),
      ]);
      return { name, symbol, decimals: Number(decimals) };
    },
    totalSupplyAt: (token, block) =>
      client.readContract({ address: address(token), abi: erc20Abi, functionName: "totalSupply", blockNumber: block }),
    countTransfers: async (token, fromBlock, toBlock) =>
      (await client.getLogs({ address: address(token), event: transferEvent, fromBlock, toBlock })).length,
  };
}

/** The last block whose timestamp is at or before the target time. */
export async function blockAtOrBefore(reader: ChainReader, targetSeconds: number, latest: bigint): Promise<bigint> {
  if ((await reader.blockTimestamp(latest)) <= targetSeconds) return latest;
  // Walk back with growing steps until a block at or before the target is found, then bisect.
  let high = latest;
  let step = 1024n;
  let low = latest > step ? latest - step : 0n;
  while (low > 0n && (await reader.blockTimestamp(low)) > targetSeconds) {
    high = low;
    step *= 2n;
    low = low > step ? low - step : 0n;
  }
  if ((await reader.blockTimestamp(low)) > targetSeconds) throw new Error("The requested time is before the first block of the chain.");
  while (high - low > 1n) {
    const mid = (low + high) / 2n;
    if ((await reader.blockTimestamp(mid)) <= targetSeconds) low = mid; else high = mid;
  }
  return low;
}

/** Counts Transfer events over a block range, splitting the range when the RPC refuses a large one. */
export async function countTransfersInRange(reader: ChainReader, token: string, fromBlock: bigint, toBlock: bigint): Promise<number> {
  let requests = 0;
  async function count(from: bigint, to: bigint, chunk: bigint): Promise<number> {
    if (from > to) return 0;
    let total = 0;
    for (let start = from; start <= to; start += chunk) {
      const end = start + chunk - 1n < to ? start + chunk - 1n : to;
      if (++requests > MAX_LOG_REQUESTS) throw new Error("The transfer window needs too many log requests; try again later.");
      try {
        total += await reader.countTransfers(token, start, end);
      } catch (error) {
        if (chunk <= MIN_LOG_CHUNK) throw error;
        // The RPC refused this range (too many blocks or results). Use smaller ranges for it.
        total += await count(start, end, chunk / 4n);
      }
    }
    return total;
  }
  return count(fromBlock, toBlock, MAX_LOG_CHUNK);
}

export type AssetChainTokenReading = {
  token: { address: string; name: string; symbol: string; decimals: number };
  transfers_24h: number;
  total_supply: number;
  total_supply_raw: string;
  window: { start_block: string; end_block: string; start_time: string; end_time: string };
  requested_observation_time: string;
};

/** Facts about one token for the 24 hours ending at the observation time. */
export async function readTokenAt(
  reader: ChainReader,
  tokenAddress: string,
  observationMs: number,
  expectedSymbol?: string,
): Promise<AssetChainTokenReading> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(tokenAddress)) throw new Error("Invalid token address.");
  const token = tokenAddress.toLowerCase();
  const info = await reader.tokenInfo(token);
  if (expectedSymbol && info.symbol.trim().toLowerCase() !== expectedSymbol.trim().toLowerCase()) {
    throw new Error(`The contract ${token} reports the symbol ${info.symbol}, not ${expectedSymbol}; refusing to use it.`);
  }
  const latest = await reader.latestBlock();
  const safeHead = latest > CONFIRMATION_BLOCKS ? latest - CONFIRMATION_BLOCKS : 0n;
  const observationSeconds = Math.floor(observationMs / 1000);
  if ((await reader.blockTimestamp(safeHead)) < observationSeconds) {
    throw new Error("The observation time is too recent to be confirmed on-chain yet.");
  }
  const endBlock = await blockAtOrBefore(reader, observationSeconds, safeHead);
  const startBlock = (await blockAtOrBefore(reader, observationSeconds - WINDOW_SECONDS, endBlock)) + 1n;
  const [transfers, supplyRaw, startTime, endTime] = await Promise.all([
    countTransfersInRange(reader, token, startBlock, endBlock),
    reader.totalSupplyAt(token, endBlock),
    reader.blockTimestamp(startBlock <= endBlock ? startBlock : endBlock),
    reader.blockTimestamp(endBlock),
  ]);
  return {
    token: { address: token, name: info.name, symbol: info.symbol, decimals: info.decimals },
    transfers_24h: transfers,
    total_supply: Number(formatUnits(supplyRaw, info.decimals)),
    total_supply_raw: supplyRaw.toString(),
    window: {
      start_block: startBlock.toString(),
      end_block: endBlock.toString(),
      start_time: new Date(startTime * 1000).toISOString(),
      end_time: new Date(endTime * 1000).toISOString(),
    },
    requested_observation_time: new Date(observationMs).toISOString(),
  };
}

/** Evidence for a market: the same shape every other provider returns. */
export async function assetChainTokenEvidence(
  tokenAddress: string,
  observationMs: number,
  expectedSymbol?: string,
  reader?: ChainReader,
): Promise<DataSourceResult<AssetChainTokenReading>> {
  const data = await readTokenAt(reader ?? await viemChainReader(), tokenAddress, observationMs, expectedSymbol);
  return {
    provider: "assetchain",
    sourceUrl: `https://scan.assetchain.org/token/${data.token.address}`,
    retrievedAt: new Date().toISOString(),
    contentHash: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
    data,
  };
}

/**
 * The current value for each token template, so a target can be set from it. Templates for the same token share
 * one lookup. A token that cannot be read (or whose symbol does not match) is left out; its template is skipped.
 */
export async function fetchAssetChainSpots(
  templates: ReadonlyArray<{ id: string; metric: string; tokenAddress: string; tokenSymbol?: string }>,
  reader?: ChainReader,
  now = Date.now(),
): Promise<Map<string, number>> {
  const chain = reader ?? await viemChainReader();
  const spots = new Map<string, number>();
  const readings = new Map<string, AssetChainTokenReading | null>();
  for (const template of templates) {
    const key = `${template.tokenAddress.toLowerCase()}|${template.tokenSymbol ?? ""}`;
    if (!readings.has(key)) {
      try {
        // A minute in the past, so the block is certainly confirmed.
        readings.set(key, await readTokenAt(chain, template.tokenAddress, now - 60_000, template.tokenSymbol));
      } catch (error) {
        console.error(`Could not read token ${template.tokenAddress}:`, error instanceof Error ? error.message : "Unknown error");
        readings.set(key, null);
      }
    }
    const reading = readings.get(key);
    if (!reading) continue;
    const value = template.metric === "total_supply" ? reading.total_supply : template.metric === "transfers_24h" ? reading.transfers_24h : null;
    if (value !== null && Number.isFinite(value)) spots.set(template.id, value);
  }
  return spots;
}
