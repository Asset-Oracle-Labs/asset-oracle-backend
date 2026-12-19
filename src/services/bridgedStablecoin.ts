/**
 * Full security audit (12 Dec 2026), N6: on Base, markets settle in bridged USDT (6 decimals; BaseScan calls it
 * Bridged Tether USD). Tether doesn't issue or redeem it there, so its value depends on the bridge that made it. Until
 * volume grows, Base stakes stay small. The website keeps the same caps (src/utils/bridgedStablecoin.ts there).
 */

/** Chains whose stake token is a bridged copy rather than one the issuer mints there. */
export const BRIDGED_USDT_CHAIN_IDS: readonly number[] = [8453];

/** Base stake caps, in whole tokens: one wallet on one market, and one market's two sides together. */
export const BASE_STAKE_CAPS = { maxStakePerWallet: 50, maxPool: 500 } as const;

export function isBridgedUsdtChain(chainId: number): boolean {
  return BRIDGED_USDT_CHAIN_IDS.includes(chainId);
}

/** The stake caps a chain adds, or null when it adds none. */
export function chainStakeCaps(chainId: number): { maxStakePerWallet: number; maxPool: number } | null {
  return isBridgedUsdtChain(chainId) ? BASE_STAKE_CAPS : null;
}

/** One sentence for the person, on a bridged-USDT chain. */
export function bridgedUsdtNote(symbol: string): string {
  return `On Base, stakes are paid in bridged ${symbol} (BaseScan calls it Bridged Tether USD). Tether doesn't issue or redeem it on Base, so its value depends on the bridge. For now Asset Oracle's site and agent connector let each wallet stake at most ${BASE_STAKE_CAPS.maxStakePerWallet} ${symbol} on a Base market, and the whole market at most ${BASE_STAKE_CAPS.maxPool} ${symbol}; the contract doesn't enforce this yet.`;
}
