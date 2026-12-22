import { getAddress, isAddress } from "viem";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { database } from "../config/database.js";
import { NETWORK, type NetworkName } from "../config/network.js";
import { createEvmPublicClient, getEvmChain } from "../config/chainRegistry.js";

/**
 * Crowd odds: what the people staking on a market think, read from the market's own YES and NO pools on Asset Chain.
 * This is Asset Oracle's own data (no third-party licence), so it can be offered in the developer API: the live
 * probability of each market, its hourly history (mainnet), and the final outcome of every settled market.
 */
const GET_MARKET_ABI = [{
  type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }],
  outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" },
    { name: "stablecoin", type: "uint8" }, { name: "question", type: "string" }, { name: "resolutionRules", type: "string" },
    { name: "evidenceSource", type: "string" }, { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" },
    { name: "resolvedAt", type: "uint64" }, { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" },
    { name: "totalStaked", type: "uint256" }, { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" },
    { name: "evidenceHash", type: "bytes32" },
  ] }],
}] as const;

export type MarketPools = { yes: bigint; no: bigint; total: bigint; outcome: number; status: number; resolvedAt: number | null };

/** Pure: the crowd's probability of YES (0 to 1, four decimals), or null before anyone has staked. */
export function probabilityYes(yes: bigint, no: bigint): number | null {
  const total = yes + no;
  if (total <= 0n) return null;
  return Number((yes * 10_000n) / total) / 10_000;
}

/**
 * Pure: the final result once the contract has settled the market (status SETTLED, REFUNDABLE or CANCELLED in
 * Markets V5: 3, 4, 5); null while it is open, closed, disputed or in arbitration.
 */
export function finalResult(pools: Pick<MarketPools, "outcome" | "status">): "YES" | "NO" | "INVALID" | "REFUNDED" | "CANCELLED" | null {
  if (pools.status === 4) return "REFUNDED";
  if (pools.status === 5) return "CANCELLED";
  if (pools.status !== 3) return null;
  return pools.outcome === 1 ? "YES" : pools.outcome === 2 ? "NO" : "INVALID";
}

/** Pure: whether hourly odds history is recorded. Mainnet: yes; testnet: no (keeps its free database small). */
export function oddsHistoryEnabled(env: NodeJS.ProcessEnv = process.env, network: NetworkName = NETWORK.name): boolean {
  const setting = env.ODDS_HISTORY_ENABLED?.trim().toLowerCase();
  if (setting === "true") return true;
  if (setting === "false") return false;
  return network === "mainnet";
}

export function currentManager(chainId = NETWORK.chainId): `0x${string}` | null {
  const configured = getEvmChain(chainId)?.contracts.marketManager;
  const legacy = chainId === NETWORK.chainId ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS : undefined;
  const manager = (configured ?? legacy)?.trim();
  return manager && isAddress(manager) ? getAddress(manager) : null;
}

const clients = new Map<number, ReturnType<typeof createEvmPublicClient>>();
function chain(chainId: number) {
  let client = clients.get(chainId);
  if (!client) {
    client = createEvmPublicClient(chainId);
    clients.set(chainId, client);
  }
  return client;
}

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<MarketPools | null> }>();

/** One market's pools and outcome, cached for a minute. Null when it cannot be read. */
export function readMarketPools(manager: `0x${string}`, marketId: string, chainId = NETWORK.chainId): Promise<MarketPools | null> {
  const key = `${chainId}:${manager.toLowerCase()}:${marketId}`;
  const known = cache.get(key);
  if (known && Date.now() - known.at < CACHE_MS) return known.value;
  const value = chain(chainId).readContract({ address: manager, abi: GET_MARKET_ABI, functionName: "getMarket", args: [BigInt(marketId)] })
    .then((market) => ({
      yes: market.totalYes, no: market.totalNo, total: market.totalStaked, outcome: Number(market.outcome), status: Number(market.status),
      resolvedAt: Number(market.resolvedAt) > 0 ? Number(market.resolvedAt) * 1000 : null,
    }))
    .catch(() => null);
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 2000) for (const [k, v] of cache) if (Date.now() - v.at > CACHE_MS) cache.delete(k);
  return value;
}

/** Many markets' pools, a few at a time so the RPC is not flooded. */
export async function readManyPools(manager: `0x${string}`, marketIds: readonly string[], concurrency = 6, chainId = NETWORK.chainId): Promise<Map<string, MarketPools | null>> {
  const result = new Map<string, MarketPools | null>();
  let next = 0;
  async function worker() {
    while (next < marketIds.length) {
      const id = marketIds[next++];
      result.set(id, await readMarketPools(manager, id, chainId));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, marketIds.length) }, worker));
  return result;
}

/** Pure: the public form of a market's crowd odds. Pools are in the stablecoin's smallest unit, as strings. */
export function publicCrowd(pools: MarketPools | null) {
  if (!pools) return null;
  return {
    probabilityYes: probabilityYes(pools.yes, pools.no),
    yesPool: pools.yes.toString(),
    noPool: pools.no.toString(),
    totalStaked: pools.total.toString(),
  };
}

let ready: Promise<void> | null = null;
export function initializeOddsHistoryStore(): Promise<void> {
  ready ??= (async () => {
    await database.query(`
      CREATE TABLE IF NOT EXISTS market_odds_history (
        chain_id INTEGER NOT NULL,
        manager_address TEXT NOT NULL,
        market_id TEXT NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL,
        yes_pool NUMERIC NOT NULL,
        no_pool NUMERIC NOT NULL,
        probability_yes NUMERIC,
        PRIMARY KEY (chain_id, manager_address, market_id, recorded_at)
      )
    `);
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

/** How often the crowd's odds are recorded: every 10 minutes, so the market chart can show 1H and 3H (owner, 22 Dec 2026). */
export const ODDS_SLOT_MS = 10 * 60_000;
/** 10-minute readings are kept this long; older ones keep only the reading on the hour, as before. */
export const FINE_ODDS_KEEP_MS = 48 * 3_600_000;

/** Pure: the start of the 10-minute slot a time falls in. */
export function oddsSlot(now: number): Date {
  return new Date(Math.floor(now / ODDS_SLOT_MS) * ODDS_SLOT_MS);
}

/**
 * Records one reading of every open market's odds on the current contract (run every 10 minutes by the lifecycle
 * bot). The time is rounded down to the 10-minute slot, so a rerun in the same slot adds nothing. Readings older than
 * 48 hours that are not on the hour are removed, so the table grows no faster than before. Returns how many were
 * recorded.
 */
export async function recordOddsSnapshots(now = Date.now()): Promise<number> {
  const manager = currentManager();
  if (!manager) return 0;
  await initializeOddsHistoryStore();
  const markets = await database.query<{ onchain_market_id: string }>(
    `SELECT onchain_market_id FROM market_proposals
     WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = ${NETWORK.chainId}
       AND lower(onchain_manager_address) = $1 AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND "closesAt" > to_timestamp($2 / 1000.0)
     ORDER BY "closesAt" ASC LIMIT 500`,
    [manager.toLowerCase(), now],
  );
  const ids = markets.rows.map((row) => row.onchain_market_id);
  const pools = await readManyPools(manager, ids);
  const hour = oddsSlot(now);
  let recorded = 0;
  for (const id of ids) {
    const reading = pools.get(id);
    if (!reading || reading.yes + reading.no === 0n) continue;
    const saved = await database.query(
      `INSERT INTO market_odds_history (chain_id, manager_address, market_id, recorded_at, yes_pool, no_pool, probability_yes)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [NETWORK.chainId, manager.toLowerCase(), id, hour, reading.yes.toString(), reading.no.toString(), probabilityYes(reading.yes, reading.no)],
    );
    recorded += saved.rowCount ?? 0;
  }
  await database.query(
    `DELETE FROM market_odds_history WHERE recorded_at < $1 AND date_trunc('hour', recorded_at) <> recorded_at`,
    [new Date(now - FINE_ODDS_KEEP_MS)],
  );
  return recorded;
}

/**
 * The crowd's odds as they were `delayMinutes` ago (the last hourly snapshot at or before then), for plans that see
 * odds with a delay. A market with no snapshot that old gets null.
 */
export async function delayedCrowds(manager: string, marketIds: readonly string[], delayMinutes: number, now = Date.now(), chainId = NETWORK.chainId) {
  const result = new Map<string, ReturnType<typeof publicCrowd>>();
  if (marketIds.length === 0) return result;
  await initializeOddsHistoryStore();
  const rows = await database.query<{ market_id: string; yes_pool: string; no_pool: string }>(
    `SELECT DISTINCT ON (market_id) market_id, yes_pool::text, no_pool::text FROM market_odds_history
     WHERE chain_id = $1 AND manager_address = lower($2) AND market_id = ANY($3::text[]) AND recorded_at <= $4
     ORDER BY market_id, recorded_at DESC`,
    [chainId, manager, [...marketIds], new Date(now - delayMinutes * 60_000)],
  );
  for (const row of rows.rows) {
    const yes = BigInt(row.yes_pool.split(".")[0]);
    const no = BigInt(row.no_pool.split(".")[0]);
    result.set(row.market_id, publicCrowd({ yes, no, total: yes + no, outcome: 0, status: 0, resolvedAt: null }));
  }
  return result;
}

export async function oddsHistory(manager: string, marketId: string, from: Date, to: Date, limit: number, chainId = NETWORK.chainId) {
  await initializeOddsHistoryStore();
  const rows = await database.query<{ recorded_at: Date; yes_pool: string; no_pool: string; probability_yes: string | null }>(
    `SELECT recorded_at, yes_pool::text, no_pool::text, probability_yes::text FROM market_odds_history
     WHERE chain_id = $1 AND manager_address = lower($2) AND market_id = $3 AND recorded_at >= $4 AND recorded_at <= $5
     ORDER BY recorded_at ASC LIMIT $6`,
    [chainId, manager, marketId, from, to, limit],
  );
  return rows.rows.map((row) => ({
    at: new Date(row.recorded_at).toISOString(),
    probabilityYes: row.probability_yes === null ? null : Number(row.probability_yes),
    yesPool: row.yes_pool,
    noPool: row.no_pool,
  }));
}
