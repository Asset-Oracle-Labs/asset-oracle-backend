import { readManyPools, type MarketPools } from "./crowdOdds.js";

/** On-chain statuses that need no result: REFUNDABLE (one side or nobody staked, or timed out) and CANCELLED. */
export const NO_RESULT_NEEDED_STATUSES: ReadonlySet<number> = new Set([4, 5]);

type OnchainRef = { id: string; onchainMarketId?: string | null; onchainManagerAddress?: string | null; onchainChainId?: number | null };

/** Contract statuses OPEN and CLOSED: the market has not been settled or refunded yet. */
const NOT_FINISHED_STATUSES: ReadonlySet<number> = new Set([0, 1]);

/**
 * Pure: whether a market that is past its time needs no result. That is a market already refunded or cancelled, and
 * also one where a side has no stakes (or nobody staked): the contract refunds it when it is closed, so there is
 * nothing to collect evidence for or vote on, even before the bot has closed it (owner, 20 Dec 2026).
 */
export function poolsNeedNoResult(pools: Pick<MarketPools, "status" | "yes" | "no"> | null | undefined): boolean {
  if (!pools) return false;
  if (NO_RESULT_NEEDED_STATUSES.has(pools.status)) return true;
  return NOT_FINISHED_STATUSES.has(pools.status) && (pools.yes === 0n || pools.no === 0n);
}

/**
 * Pure: proposal ids whose market status says no result is needed.
 */
export function idsNeedingNoResult(items: ReadonlyArray<{ id: string; status: number | null | undefined }>): Set<string> {
  return new Set(items.filter((item) => item.status !== null && item.status !== undefined && NO_RESULT_NEEDED_STATUSES.has(item.status)).map((item) => item.id));
}

/**
 * Proposals whose market needs no result (refunded or cancelled on-chain, or a side with no stakes), so no evidence, no vote table and
 * no "research by hand" alert is sent for them. A failed read leaves the proposal in (the old behaviour), never out.
 */
export async function proposalsNeedingNoResult(proposals: ReadonlyArray<OnchainRef>): Promise<Set<string>> {
  const byManager = new Map<string, Array<{ id: string; marketId: string }>>();
  for (const proposal of proposals) {
    const manager = proposal.onchainManagerAddress?.trim();
    const marketId = proposal.onchainMarketId?.trim();
    if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager) || !marketId || !/^[1-9][0-9]*$/.test(marketId)) continue;
    const key = manager.toLowerCase();
    byManager.set(key, [...(byManager.get(key) ?? []), { id: proposal.id, marketId }]);
  }
  const out = new Set<string>();
  for (const [manager, items] of byManager) {
    try {
      const pools = await readManyPools(manager as `0x${string}`, items.map((item) => item.marketId));
      for (const item of items) if (poolsNeedNoResult(pools.get(item.marketId))) out.add(item.id);
    } catch (error) {
      console.warn("Could not read market statuses; treating all as still needing a result:", error instanceof Error ? error.message : "unknown error");
    }
  }
  return out;
}


/** Chain-scoped variant for EVM workers. A proposal can be published on several chains. */
export async function proposalsNeedingNoResultByChain(proposals: ReadonlyArray<OnchainRef>): Promise<Set<string>> {
  const groups = new Map<string, { chainId: number; manager: string; items: Array<{ id: string; marketId: string }> }>();
  for (const proposal of proposals) {
    const manager = proposal.onchainManagerAddress?.trim();
    const marketId = proposal.onchainMarketId?.trim();
    const chainId = Number(proposal.onchainChainId);
    if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager) || !marketId || !/^[1-9][0-9]*$/.test(marketId) || !Number.isSafeInteger(chainId) || chainId <= 0) continue;
    const key = chainId + ":" + manager.toLowerCase();
    const group = groups.get(key) ?? { chainId, manager: manager.toLowerCase(), items: [] };
    group.items.push({ id: proposal.id, marketId });
    groups.set(key, group);
  }
  const out = new Set<string>();
  for (const group of groups.values()) {
    try {
      const pools = await readManyPools(group.manager as `0x${string}`, group.items.map((item) => item.marketId), 6, group.chainId);
      for (const item of group.items) {
        if (poolsNeedNoResult(pools.get(item.marketId))) {
          out.add(group.chainId + ":" + group.manager + ":" + item.id);
        }
      }
    } catch (error) {
      console.warn("Could not read chain-scoped market statuses; treating all as still needing a result:", error instanceof Error ? error.message : "unknown error");
    }
  }
  return out;
}
