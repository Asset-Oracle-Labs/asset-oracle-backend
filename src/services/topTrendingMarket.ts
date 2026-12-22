/**
 * Top trending market (owner, 22 Dec 2026): the daily main-channel post that replaced the market of the day. It is the
 * open market with the most stakes (each Staked event counts once); a tie goes to the market with the most staked in
 * total, then to the one closing soonest. Only markets still open for at least another hour count, so people can act on
 * the post. The site's own market of the day (marketOfTheDay.ts) is unchanged.
 */

export type TrendingCandidate = {
  market_id: string;
  closes_at: Date | string;
  /** How many stakes the market has had (Staked events). */
  stakes: number;
  yes_total: string;
  no_total: string;
  outcome: number | null;
};

const MIN_OPEN_MS = 3_600_000;

/** Pure: the top trending market among `markets`, or null when no open market has a stake yet. */
export function pickTopTrending<T extends TrendingCandidate>(markets: readonly T[], nowMs: number): T | null {
  let best: { market: T; stakes: number; amount: bigint; close: number } | null = null;
  for (const market of markets) {
    const close = new Date(market.closes_at).getTime();
    if (market.outcome !== null || !Number.isFinite(close) || close - nowMs < MIN_OPEN_MS) continue;
    const stakes = Number(market.stakes) || 0;
    if (stakes <= 0) continue;
    const amount = BigInt(market.yes_total || "0") + BigInt(market.no_total || "0");
    if (!best || stakes > best.stakes
      || (stakes === best.stakes && amount > best.amount)
      || (stakes === best.stakes && amount === best.amount && close < best.close)) {
      best = { market, stakes, amount, close };
    }
  }
  return best?.market ?? null;
}
