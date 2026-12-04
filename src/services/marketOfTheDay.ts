import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { bigClubCount } from "./footballDataMatches.js";
import { listPublishedMarkets } from "./marketStore.js";
import { adminCard } from "./adminMessages.js";
import { notifyOnce } from "./telegramNotifier.js";

/**
 * Milestone 3 "Market of the day": one headline market a day, picked automatically by importance unless the owner
 * pinned a headline market today (that one wins). Importance, highest first:
 *   1. a big match (both clubs big: +100; one: +40),
 *   2. an official release closing within 48 hours (US inflation, jobs, Fed, GDP: +90),
 *   3. the pool already in it (+1 per 10 tokens, at most +50).
 * Only markets still open for at least 2 more hours and closing within 8 days qualify, so the pick is always live.
 * Market makers are asked once a day (Telegram) to add the starting pool.
 */

export type MotdCandidate = {
  id: string;
  question: string;
  category: string;
  closesAt: string;
  sourceId: string;
  query: Record<string, unknown>;
  headlineAt: string | null;
  /** Tokens staked so far (whole tokens). */
  pool: number;
};

const RELEASE_SOURCES = new Set(["bls", "fred"]);

/** Days since 1970-01-01 in Lagos time. */
export function lagosDay(nowMs: number): number {
  return Math.floor((nowMs + 3_600_000) / 86_400_000);
}

/** Pure: a market's importance and the reason shown with it, or null when it cannot be market of the day. */
export function scoreCandidate(candidate: MotdCandidate, nowMs: number): { score: number; reason: string } | null {
  const close = Date.parse(candidate.closesAt);
  if (!Number.isFinite(close) || close - nowMs < 2 * 3_600_000 || close - nowMs > 8 * 86_400_000) return null;
  let score = 0;
  let reason = "Most backed market";
  const source = candidate.sourceId.toLowerCase();
  if (source === "football-data" && typeof candidate.query.homeTeam === "string" && typeof candidate.query.awayTeam === "string") {
    const team = (name: string) => ({ name, fullName: name, crest: null });
    const big = bigClubCount({ home: team(candidate.query.homeTeam), away: team(candidate.query.awayTeam) });
    if (big === 2) { score += 100; reason = "Big match"; } else if (big === 1) { score += 40; reason = "Big match"; }
  }
  if (RELEASE_SOURCES.has(source) && close - nowMs <= 48 * 3_600_000) { score += 90; reason = "Official release day"; }
  score += Math.min(50, Math.max(0, candidate.pool) / 10);
  return { score, reason };
}

/** Pure: today's pick. An owner headline pinned today (Lagos) wins; otherwise the highest score, then the soonest close. */
export function pickMarketOfTheDay(candidates: readonly MotdCandidate[], nowMs: number): { id: string; reason: string } | null {
  const today = lagosDay(nowMs);
  const pinned = candidates
    .filter((candidate) => candidate.headlineAt && lagosDay(Date.parse(candidate.headlineAt)) === today && Date.parse(candidate.closesAt) > nowMs)
    .sort((a, b) => Date.parse(b.headlineAt!) - Date.parse(a.headlineAt!))[0];
  if (pinned) return { id: pinned.id, reason: "Owner's pick" };
  let best: { id: string; reason: string; score: number; close: number } | null = null;
  for (const candidate of candidates) {
    const scored = scoreCandidate(candidate, nowMs);
    if (!scored) continue;
    const close = Date.parse(candidate.closesAt);
    if (!best || scored.score > best.score || (scored.score === best.score && close < best.close)) {
      best = { id: candidate.id, reason: scored.reason, score: scored.score, close };
    }
  }
  return best ? { id: best.id, reason: best.reason } : null;
}

/** Starting pool the market makers are asked to add on each side (MARKET_OF_THE_DAY_SEED, whole tokens; default 5). */
export function seedAmount(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.MARKET_OF_THE_DAY_SEED);
  return Number.isFinite(value) && value > 0 && value <= 1000 ? value : 5;
}

let cache: { at: number; result: { id: string; question: string; reason: string; seed: number } | null } | null = null;

/** Today's market of the day (cached 5 minutes), and a once-a-day message asking market makers to seed it. */
export async function getMarketOfTheDay(nowMs = Date.now()): Promise<{ id: string; question: string; reason: string; seed: number } | null> {
  if (cache && nowMs - cache.at < 5 * 60_000) return cache.result;
  const markets = await listPublishedMarkets({ limit: 2000 });
  const pools = await database.query<{ market_id: string; pool: string }>(
    `SELECT market_id::text AS market_id, COALESCE(SUM(gross_amount), 0)::text AS pool
       FROM onchain_stats_events WHERE chain_id = $1 AND event_name = 'Staked' GROUP BY market_id`,
    [NETWORK.chainId],
  ).catch(() => ({ rows: [] as Array<{ market_id: string; pool: string }> }));
  const decimals = NETWORK.feeToken.decimals ?? 6;
  const poolByMarket = new Map(pools.rows.map((row) => [row.market_id, Number(row.pool) / 10 ** decimals]));
  const candidates: MotdCandidate[] = markets.map((market) => ({
    id: market.id,
    question: market.question,
    category: market.category,
    closesAt: market.closesAt,
    sourceId: market.resolutionRule.sourceId,
    query: (market.resolutionRule.query ?? {}) as Record<string, unknown>,
    headlineAt: (market as { headlineAt?: string | null }).headlineAt ?? null,
    pool: poolByMarket.get(String(market.onchainMarketId ?? "")) ?? 0,
  }));
  const pick = pickMarketOfTheDay(candidates, nowMs);
  const chosen = pick ? candidates.find((candidate) => candidate.id === pick.id) ?? null : null;
  const result = pick && chosen ? { id: pick.id, question: chosen.question, reason: pick.reason, seed: seedAmount() } : null;
  cache = { at: nowMs, result };
  if (result) {
    void notifyOnce(`market-of-the-day:${NETWORK.name}:${lagosDay(nowMs)}`, adminCard({
      icon: "⭐",
      title: "Market of the day",
      lines: [result.question, `Market makers: please add a starting pool of ${result.seed} ${NETWORK.feeToken.symbol} on YES and on NO.`],
      facts: [["Why", result.reason]],
      tagOwner: false,
    }), "admin").catch(() => undefined);
  }
  return result;
}
