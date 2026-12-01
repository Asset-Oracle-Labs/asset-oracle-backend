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
