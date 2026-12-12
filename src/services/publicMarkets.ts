import { isAddress } from "viem";
import { getDefaultEvmChain } from "../config/chainRegistry.js";
import { finalResult, publicCrowd, readMarketPools, type MarketPools } from "./crowdOdds.js";
import type { listPublishedMarkets } from "./marketStore.js";
import { marketInfluence } from "./influenceableMarkets.js";

/**
 * The public shape of a published market, shared by the developer API (/v1/markets) and the MCP server, so both
 * describe a market the same way.
 */
export type PublishedMarket = Awaited<ReturnType<typeof listPublishedMarkets>>[number];

export function publicMarket(m: PublishedMarket, pools: MarketPools | null = null) {
  return {
    id: m.onchainMarketId, question: m.question, description: m.description, category: m.category,
    closesAt: m.closesAt, resolvesAt: m.resolvesAt, createdAt: m.submittedAt,
    contract: { chainId: m.onchainChainId, manager: m.onchainManagerAddress, transaction: m.onchainTxHash },
    // The crowd's view, read from the market's own pools on Asset Chain (Asset Oracle's own data).
    crowd: publicCrowd(pools),
    result: pools ? finalResult(pools) : null,
    // Deep audit D1: a market whose number a player can move says so, with its stake caps (whole tokens).
    influence: marketInfluence(m.resolutionRule),
  };
}

/** Each market's pools, read a few at a time (cached for a minute). */
export async function poolsFor(markets: readonly PublishedMarket[]): Promise<Array<MarketPools | null>> {
  const out: Array<MarketPools | null> = new Array(markets.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < markets.length) {
      const index = next++;
      const m = markets[index];
      const manager = m.onchainManagerAddress && isAddress(m.onchainManagerAddress) ? m.onchainManagerAddress as `0x${string}` : null;
      out[index] = manager && m.onchainMarketId ? await readMarketPools(manager, m.onchainMarketId, m.onchainChainId ?? getDefaultEvmChain().chainId) : null;
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, markets.length) }, worker));
  return out;
}
