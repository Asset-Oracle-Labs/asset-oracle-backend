import { getAddress, parseAbiItem } from "viem";
import { database } from "../config/database.js";
import { EVM_CHAINS, createEvmPublicClient, type EvmChainConfig } from "../config/chainRegistry.js";

/**
 * Maker points (owner, 22 Dec 2026): a wallet whose limit order on the position exchange gets filled earns 10 points,
 * plus 1 point per whole USDT filled, up to 20 more. It keeps the order book full, which keeps the spread tight.
 * A fill of your own order (taker = maker) earns nothing, a fill needs at least 1 whole USDT, and the points count
 * inside the overall 500-a-day cap. Only orders filled after this started count: each exchange's cursor starts at
 * the block it was first read.
 */

export const MAKER_BASE_POINTS = 10;
export const MAKER_PER_USDT = 1;
export const MAKER_BONUS_CAP = 20;
const CONFIRMATIONS = 3n;
const MAX_BLOCKS_PER_RUN = 5_000n;

const placedEvent = parseAbiItem("event OrderPlaced(uint256 indexed orderId, uint256 indexed marketId, address indexed maker, bool yesSide, bool isSell, uint256 amount, uint256 price)");
const filledEvent = parseAbiItem("event OrderFilled(uint256 indexed orderId, uint256 indexed marketId, address indexed taker, uint256 amount, uint256 paid, uint256 fee)");

/**
 * Pure: points for one fill, or 0. `amount` is the position units filled; `paid` the money that changed hands, both
 * in the token's smallest unit. The bonus follows the money, so a fill at 5 cents can't earn like one at 95.
 */
export function makerFillPoints(maker: string, taker: string, paid: bigint, decimals: number): number {
  if (maker.toLowerCase() === taker.toLowerCase()) return 0;
  const unit = 10n ** BigInt(decimals);
  if (paid < unit) return 0;
  const whole = Number(paid / unit);
  return MAKER_BASE_POINTS + Math.min(MAKER_BONUS_CAP, whole * MAKER_PER_USDT);
}

export type MakerExchange = { chainId: number; address: string; decimals: number; chain: EvmChainConfig };

/** Pure: every enabled chain's position exchange, with its USDT decimals. */
export function makerExchanges(chains: readonly EvmChainConfig[]): MakerExchange[] {
  return chains.flatMap((chain) => {
    const address = chain.contracts.positionExchange;
    const decimals = chain.tokens.USDT?.decimals ?? Object.values(chain.tokens)[0]?.decimals;
    if (!chain.enabled || !address || !/^0x[0-9a-fA-F]{40}$/.test(address) || typeof decimals !== "number") return [];
    return [{ chainId: chain.chainId, address: address.toLowerCase(), decimals, chain }];
  });
}

let tablesReady = false;
async function ensureMakerTables(): Promise<void> {
  if (tablesReady) return;
  await database.query(`
    CREATE TABLE IF NOT EXISTS maker_orders (
      chain_id INTEGER NOT NULL, exchange TEXT NOT NULL, order_id NUMERIC(78, 0) NOT NULL, maker TEXT NOT NULL,
      market_id NUMERIC(78, 0) NOT NULL, PRIMARY KEY (chain_id, exchange, order_id)
    )`);
  await database.query("CREATE TABLE IF NOT EXISTS maker_point_cursors (chain_id INTEGER NOT NULL, exchange TEXT NOT NULL, last_block BIGINT NOT NULL, PRIMARY KEY (chain_id, exchange))");
  tablesReady = true;
}

type Credit = (wallet: string, eventKey: string, points: number, metadata: Record<string, unknown>) => Promise<number>;

/** One pass over each exchange: remember new orders' makers, then credit makers for new fills. Returns fills paid. */
export async function runMakerPoints(credit: Credit, chains: readonly EvmChainConfig[] = EVM_CHAINS): Promise<number> {
  const exchanges = makerExchanges(chains);
  if (exchanges.length === 0) return 0;
  await ensureMakerTables();
  let paid = 0;
  for (const exchange of exchanges) {
    try {
      const client = createEvmPublicClient(exchange.chainId);
      const head = await client.getBlockNumber();
      const safeHead = head > CONFIRMATIONS ? head - CONFIRMATIONS : 0n;
      const cursor = await database.query<{ last_block: string }>(
        "SELECT last_block::text FROM maker_point_cursors WHERE chain_id = $1 AND exchange = $2", [exchange.chainId, exchange.address]);
      if (!cursor.rows[0]) {
        // Starts now: fills before this feature never earn maker points.
        await database.query("INSERT INTO maker_point_cursors (chain_id, exchange, last_block) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [exchange.chainId, exchange.address, safeHead.toString()]);
        continue;
      }
      const last = BigInt(cursor.rows[0].last_block);
      if (last >= safeHead) continue;
      const toBlock = last + MAX_BLOCKS_PER_RUN < safeHead ? last + MAX_BLOCKS_PER_RUN : safeHead;
      const address = getAddress(exchange.address);
      const [placed, fills] = await Promise.all([
        client.getLogs({ address, event: placedEvent, fromBlock: last + 1n, toBlock }),
        client.getLogs({ address, event: filledEvent, fromBlock: last + 1n, toBlock }),
      ]);
      for (const log of placed) {
        const { orderId, marketId, maker } = log.args;
        if (orderId === undefined || marketId === undefined || !maker) continue;
        await database.query(
          "INSERT INTO maker_orders (chain_id, exchange, order_id, maker, market_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
          [exchange.chainId, exchange.address, orderId.toString(), maker.toLowerCase(), marketId.toString()]);
      }
      for (const log of fills) {
        const { orderId, marketId, taker, paid: money } = log.args;
        if (orderId === undefined || !taker || money === undefined) continue;
        const order = await database.query<{ maker: string }>(
          "SELECT maker FROM maker_orders WHERE chain_id = $1 AND exchange = $2 AND order_id = $3", [exchange.chainId, exchange.address, orderId.toString()]);
        // An order placed before the cursor started has no maker on record and earns nothing.
        const maker = order.rows[0]?.maker;
        if (!maker) continue;
        const points = makerFillPoints(maker, taker, money, exchange.decimals);
        if (points <= 0) continue;
        const credited = await credit(maker, `maker:${exchange.chainId}:${exchange.address}:${log.transactionHash}:${log.logIndex}`, points, {
          chainId: exchange.chainId, exchange: exchange.address, orderId: orderId.toString(), marketId: marketId?.toString(), taker: taker.toLowerCase(),
        });
        if (credited > 0) paid += 1;
      }
      await database.query("UPDATE maker_point_cursors SET last_block = $3 WHERE chain_id = $1 AND exchange = $2", [exchange.chainId, exchange.address, toBlock.toString()]);
    } catch (error) {
      console.warn(`Maker points (chain ${exchange.chainId}) skipped:`, error instanceof Error ? error.message : "unknown error");
    }
  }
  return paid;
}
