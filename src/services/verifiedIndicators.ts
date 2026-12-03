import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";

/**
 * Verified African Indicators: official figures (CBN reserves, NGX All-Share, inflation, policy rates, fuel prices,
 * GDP) read by validators on the publisher's own page when they settle an official-figure market. A figure is
 * published only when at least VERIFIED_AGREEMENT validators entered the same number, so every value is checked by
 * independent people and tied to the market, the source links and the on-chain votes. Asset Oracle's own dataset.
 */
export const VERIFIED_AGREEMENT = 3;

/** Pure: the number at least `needed` validators agree on (compared at 6 significant figures), or null. */
export function consensusFigure(figures: ReadonlyArray<number | null>, needed = VERIFIED_AGREEMENT): { value: number; agreeing: number } | null {
  const counts = new Map<string, { value: number; agreeing: number }>();
  for (const figure of figures) {
    if (figure === null || !Number.isFinite(figure)) continue;
    const key = Number(figure.toPrecision(6)).toString();
    const entry = counts.get(key) ?? { value: Number(figure.toPrecision(6)), agreeing: 0 };
    entry.agreeing += 1;
    counts.set(key, entry);
  }
  const best = [...counts.values()].sort((a, b) => b.agreeing - a.agreeing)[0];
  return best && best.agreeing >= needed ? best : null;
}

export type VerifiedIndicator = {
  marketId: string;
  question: string;
  closedAt: string;
  value: number;
  validatorsAgreeing: number;
  sources: string[];
  recordedAt: string;
};

/** Verified figures on a market contract, newest first. */
export async function listVerifiedIndicators(manager: string, since: Date, limit: number): Promise<VerifiedIndicator[]> {
  const rows = await database.query<{
    onchain_market_id: string; question: string; closesAt: Date; figure: string | null; source_url: string; recorded_at: Date;
  }>(
    `SELECT p.onchain_market_id, p.question, p."closesAt", v.figure::text AS figure, v.source_url, v.recorded_at
       FROM market_proposals p
       JOIN validator_source_links v
         ON v.chain_id = ${NETWORK.chainId} AND v.manager_address = lower(p.onchain_manager_address) AND v.market_id = p.onchain_market_id
      WHERE p.status = 'APPROVED' AND p.onchain_chain_id = ${NETWORK.chainId}
        AND lower(p.onchain_manager_address) = lower($1)
        AND p."resolutionRule"->>'sourceId' = 'official-release'
        AND p."closesAt" >= $2 AND v.figure IS NOT NULL
      ORDER BY p."closesAt" DESC, v.recorded_at ASC
      LIMIT 2000`,
    [manager, since],
  );
  const byMarket = new Map<string, typeof rows.rows>();
  for (const row of rows.rows) byMarket.set(row.onchain_market_id, [...(byMarket.get(row.onchain_market_id) ?? []), row]);
  const out: VerifiedIndicator[] = [];
  for (const [marketId, links] of byMarket) {
    const consensus = consensusFigure(links.map((link) => (link.figure === null ? null : Number(link.figure))));
    if (!consensus) continue;
    const agreeing = links.filter((link) => link.figure !== null && Number(Number(link.figure).toPrecision(6)) === consensus.value);
    out.push({
      marketId,
      question: links[0].question,
      closedAt: new Date(links[0].closesAt).toISOString(),
      value: consensus.value,
      validatorsAgreeing: consensus.agreeing,
      sources: [...new Set(agreeing.map((link) => link.source_url))],
      recordedAt: new Date(agreeing[agreeing.length - 1].recorded_at).toISOString(),
    });
    if (out.length >= limit) break;
  }
  return out;
}
