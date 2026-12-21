/**
 * The settlement fee on a market with a YES or NO result, as each market contract charges it:
 *  - Markets V5 (feeOnProfit): a share of the winners' profit only, that is of the losing side's pool. A winner always
 *    gets the full stake back plus the rest of the profit.
 *  - Earlier versions (the live testnet's V3): a share of the whole pool, which can leave a winner with less than the
 *    stake when almost everyone backed the same side.
 */
export function settlementFee(totalStake: bigint, losingPool: bigint, feeBps: bigint, feeOnProfit: boolean): bigint {
  if (feeOnProfit) return (losingPool * feeBps) / 10_000n;
  return (totalStake * feeBps) / 10_000n;
}

/** One winner's payout: their share of the whole pool after the fee, in proportion to their winning stake. */
export function winnerPayout(winningStake: bigint, winningPool: bigint, totalStake: bigint, feeBps: bigint, feeOnProfit: boolean): bigint {
  if (winningStake <= 0n || winningPool <= 0n) return 0n;
  const fee = settlementFee(totalStake, totalStake - winningPool, feeBps, feeOnProfit);
  return (winningStake * (totalStake - fee)) / winningPool;
}

/**
 * What one wallet's position is owed once its market is final, whether or not it has been claimed yet.
 * Refunded (4), cancelled (5) and invalid-result markets pay the stake back; a YES or NO result pays the winning
 * share from `winnerShare`. Nothing is owed before the market is final.
 */
export async function positionPayout(
  position: { final: boolean; status: number; outcome: number; yes: bigint; no: bigint; totalYes: bigint; totalNo: bigint },
  winnerShare: (winningStake: bigint, winningPool: bigint) => bigint | Promise<bigint>,
): Promise<bigint> {
  if (!position.final) return 0n;
  if (position.status === 4 || position.status === 5 || position.outcome === 3) return position.yes + position.no;
  const winningPool = position.outcome === 1 ? position.totalYes : position.outcome === 2 ? position.totalNo : 0n;
  if (winningPool === 0n) return ((position.yes + position.no) * 7500n) / 10000n;
  const winningStake = position.outcome === 1 ? position.yes : position.no;
  if (winningStake === 0n) return 0n;
  return winnerShare(winningStake, winningPool);
}
