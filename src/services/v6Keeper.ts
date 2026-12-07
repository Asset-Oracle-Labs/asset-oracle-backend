import { getAddress, type Address, type Hex } from "viem";
import { NETWORK } from "../config/network.js";

/**
 * Mainnet (Markets V6) housekeeping, owner's approval 7 Dec 2026. The bot wallet only nudges contracts that anyone may
 * call; it never holds or receives anyone's money:
 * - parlays: advance() once the current pick's market is over (rolls the payout into the next pick, or ends it);
 * - position exchange: cancelEnded() on buy orders whose market has stopped trading, so the buyer's money goes back.
 * Off unless PARLAY_ADDRESS / POSITION_EXCHANGE_ADDRESS are set, and never on testnet.
 */

/** Markets V6 Status: OPEN, CLOSED, DISPUTED, SETTLED, REFUNDABLE, CANCELLED, ARBITRATION. */
const OVER = new Set([3, 4, 5]);
const OPEN = 0;
/** At most this many of the newest parlays / orders are looked at per run, and this many transactions sent. */
const SCAN = 200n;
const MAX_TX_PER_RUN = 25;

export type ParlayState = { id: bigint; done: boolean; currentMarketId: bigint };
export type MarketState = { status: number; closeTime: bigint };
export type OrderState = { id: bigint; maker: string; marketId: bigint; isSell: boolean; deposit: bigint };

/** Pure: parlays whose current pick's market is settled, refundable or cancelled. */
export function parlaysToAdvance(parlays: readonly ParlayState[], markets: ReadonlyMap<string, MarketState>): bigint[] {
  return parlays.filter((p) => !p.done && OVER.has(markets.get(p.currentMarketId.toString())?.status ?? -1)).map((p) => p.id);
}

/** Pure: buy orders still holding money whose market has stopped trading (not open, or past its close time). */
export function ordersToClose(orders: readonly OrderState[], markets: ReadonlyMap<string, MarketState>, nowSeconds: bigint): bigint[] {
  return orders.filter((order) => {
    if (order.isSell || order.deposit === 0n || /^0x0{40}$/i.test(order.maker)) return false;
    const market = markets.get(order.marketId.toString());
    return Boolean(market) && (market!.status !== OPEN || nowSeconds >= market!.closeTime);
  }).map((order) => order.id);
}

export function keeperAddresses(env: NodeJS.ProcessEnv = process.env, network: string = NETWORK.name): { parlay: Address | null; exchange: Address | null } {
  if (network !== "mainnet") return { parlay: null, exchange: null };
  const pick = (key: string) => {
    const value = env[key]?.trim();
    return value && /^0x[0-9a-fA-F]{40}$/.test(value) ? getAddress(value) : null;
  };
  return { parlay: pick("PARLAY_ADDRESS"), exchange: pick("POSITION_EXCHANGE_ADDRESS") };
}

const parlayAbi = [
  { type: "function", name: "parlayCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "parlays", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [
    { name: "owner", type: "address" }, { name: "legCount", type: "uint8" }, { name: "current", type: "uint8" },
    { name: "done", type: "bool" }, { name: "amount", type: "uint256" }, { name: "payout", type: "uint256" }] },
  { type: "function", name: "legsOf", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ name: "marketIds", type: "uint256[]" }, { name: "sides", type: "bool[]" }] },
  { type: "function", name: "advance", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] },
] as const;

const exchangeAbi = [
  { type: "function", name: "orderCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "orders", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [
    { name: "maker", type: "address" }, { name: "marketId", type: "uint256" }, { name: "yesSide", type: "bool" }, { name: "isSell", type: "bool" },
    { name: "amount", type: "uint256" }, { name: "price", type: "uint256" }, { name: "deposit", type: "uint256" }] },
  { type: "function", name: "cancelEnded", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] },
] as const;

const statusAbi = [
  { type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" }, { name: "stablecoin", type: "uint8" },
    { name: "question", type: "string" }, { name: "resolutionRules", type: "string" }, { name: "evidenceSource", type: "string" },
    { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" }, { name: "resolvedAt", type: "uint64" },
    { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" }, { name: "totalStaked", type: "uint256" },
    { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" }, { name: "evidenceHash", type: "bytes32" }] }] },
] as const;

type Clients = {
  publicClient: { readContract: (args: never) => Promise<unknown>; simulateContract: (args: never) => Promise<unknown>; getBlock: () => Promise<{ timestamp: bigint }> };
  walletClient: { writeContract: (args: never) => Promise<Hex> };
  waitForReceipt: (hash: Hex) => Promise<unknown>;
  manager: Address;
};

/** Runs both chores; every failure stays inside (settlement is never affected). Returns what was sent. */
export async function runV6Keeper(clients: Clients, env: NodeJS.ProcessEnv = process.env): Promise<{ advanced: number; closed: number }> {
  const { parlay, exchange } = keeperAddresses(env);
  if (!parlay && !exchange) return { advanced: 0, closed: 0 };
  const read = clients.publicClient.readContract as unknown as (args: object) => Promise<unknown>;
  const simulate = clients.publicClient.simulateContract as unknown as (args: object) => Promise<unknown>;
  const write = clients.walletClient.writeContract as unknown as (args: object) => Promise<Hex>;
  const markets = new Map<string, MarketState>();
  const marketOf = async (id: bigint) => {
    const key = id.toString();
    if (!markets.has(key)) {
      const market = await read({ address: clients.manager, abi: statusAbi, functionName: "getMarket", args: [id] }) as { status: number; closeTime: bigint };
      markets.set(key, { status: Number(market.status), closeTime: BigInt(market.closeTime) });
    }
    return markets.get(key)!;
  };
  let sent = 0;
  const send = async (address: Address, abi: unknown, functionName: string, id: bigint): Promise<boolean> => {
    if (sent >= MAX_TX_PER_RUN) return false;
    try {
      await simulate({ address, abi, functionName, args: [id] });
    } catch {
      return false; // not ready yet, or already done by someone else
    }
    const hash = await write({ address, abi, functionName, args: [id] });
    sent++;
    await clients.waitForReceipt(hash);
    return true;
  };

  let advanced = 0;
  if (parlay) {
    try {
      const count = await read({ address: parlay, abi: parlayAbi, functionName: "parlayCount" }) as bigint;
      const states: ParlayState[] = [];
      for (let id = count; id > 0n && count - id < SCAN; id--) {
        const [, , current, done] = await read({ address: parlay, abi: parlayAbi, functionName: "parlays", args: [id] }) as readonly [string, number, number, boolean, bigint, bigint];
        if (done) continue;
        const [marketIds] = await read({ address: parlay, abi: parlayAbi, functionName: "legsOf", args: [id] }) as readonly [readonly bigint[], readonly boolean[]];
        const currentMarketId = marketIds[current];
        if (currentMarketId === undefined) continue;
        await marketOf(currentMarketId);
        states.push({ id, done, currentMarketId });
      }
      for (const id of parlaysToAdvance(states, markets)) if (await send(parlay, parlayAbi, "advance", id)) advanced++;
    } catch (error) {
      console.warn("Parlay keeper stopped for this run:", error instanceof Error ? error.message : "Unknown error");
    }
  }

  let closed = 0;
  if (exchange) {
    try {
      const count = await read({ address: exchange, abi: exchangeAbi, functionName: "orderCount" }) as bigint;
      const orders: OrderState[] = [];
      for (let id = count; id > 0n && count - id < SCAN; id--) {
        const [maker, marketId, , isSell, , , deposit] = await read({ address: exchange, abi: exchangeAbi, functionName: "orders", args: [id] }) as readonly [string, bigint, boolean, boolean, bigint, bigint, bigint];
        if (isSell || deposit === 0n || /^0x0{40}$/i.test(maker)) continue;
        await marketOf(marketId);
        orders.push({ id, maker, marketId, isSell, deposit });
      }
      const now = (await clients.publicClient.getBlock()).timestamp;
      for (const id of ordersToClose(orders, markets, now)) if (await send(exchange, exchangeAbi, "cancelEnded", id)) closed++;
    } catch (error) {
      console.warn("Exchange keeper stopped for this run:", error instanceof Error ? error.message : "Unknown error");
    }
  }
  return { advanced, closed };
}
