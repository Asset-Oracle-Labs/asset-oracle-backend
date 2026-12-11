/**
 * How one lifecycle job behaves when several mainnet chains share the bot service (botSchedule.ts runs one job per
 * chain). Pure, so it can be tested.
 *
 * - primary: the default chain's job. Only it runs the shared, chain-agnostic housekeeping (clean-up, ops checks,
 *   owner summary, engagement posts, Regional review, approval alerts, proposal-fee escrow jobs), so those run once.
 * - key(): alert and "first seen" keys. Market and proposal IDs repeat across chains (and the V6 contracts share
 *   addresses on Asset Chain and BNB Chain), so a secondary chain's keys carry its chain ID. The primary chain keeps
 *   the existing keys, so nothing already announced is announced again.
 * - label(): Telegram texts name the chain once more than one chain is live, so validators know where to vote.
 */
export type LifecycleChainScope = {
  multiChain: boolean;
  primary: boolean;
  chainId: number;
  chainName: string;
  key: (key: string) => string;
  label: (html: string) => string;
};

type ScopeChain = { chainId: number; name: string; enabled: boolean; default: boolean };

function escapeHtml(value: string): string {
  return value.replace(/[&<>]/g, (character) => (character === "&" ? "&amp;" : character === "<" ? "&lt;" : "&gt;"));
}

export function lifecycleChainScope(
  chains: readonly ScopeChain[],
  network: { name: string; chainId: number; label: string },
): LifecycleChainScope {
  const enabled = chains.filter((chain) => chain.enabled);
  const multiChain = network.name === "mainnet" && enabled.length > 1;
  const defaultChain = enabled.find((chain) => chain.default);
  const primary = !multiChain || defaultChain?.chainId === network.chainId;
  const chainName = enabled.find((chain) => chain.chainId === network.chainId)?.name ?? network.label;
  return {
    multiChain,
    primary,
    chainId: network.chainId,
    chainName,
    key: (key) => (primary ? key : `chain-${network.chainId}:${key}`),
    label: (html) => (multiChain ? `<b>${escapeHtml(chainName)}</b>\n${html}` : html),
  };
}

/** Approved proposals this chain still has to publish. Every chain gets every market, each with its own pool. */
export function proposalsToPublish<T extends { id: string; status: string; onchainTxHash?: string | null; onchainMarketId?: string | null }>(
  proposals: readonly T[],
  scope: Pick<LifecycleChainScope, "multiChain" | "primary">,
  publishedOnThisChain: ReadonlySet<string> | null,
): T[] {
  return proposals.filter((item) => {
    if (item.status !== "APPROVED") return false;
    const legacyPublished = Boolean(item.onchainTxHash || item.onchainMarketId);
    if (!scope.multiChain || !publishedOnThisChain) return !legacyPublished;
    // The legacy columns on a proposal only ever describe the default chain's market.
    if (scope.primary && legacyPublished) return false;
    return !publishedOnThisChain.has(String(item.id));
  });
}
