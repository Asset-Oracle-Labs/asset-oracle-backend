import { database } from "../config/database.js";
import type { CardEvent, CardLayout, QuestionOutcome } from "./matchCardMarkets.js";

/**
 * Match card storage (owner, 26 Dec 2026). One new table, match_cards; no existing table is changed. Each row is one
 * card: its event, its frozen layout (tabs, rows and the yes/no questions put on the contract), where it stands on
 * chain, and the provider's reading of the result, shown to validators as a suggestion. Slips stay on chain.
 */
export type MatchCardStatus = "PENDING" | "OPEN" | "RESOLVING" | "SETTLING" | "DONE" | "REFUNDING" | "CANCELLED" | "FAILED";

export type MatchCardRow = {
  id: string;
  chain_id: number;
  contract: string;
  onchain_card_id: string | null;
  sport: string;
  provider: string;
  provider_match_id: string;
  title: string;
  event: CardEvent;
  layout: CardLayout;
  lock_time: Date;
  resolve_after: Date;
  status: MatchCardStatus;
  questions_added: number;
  verify_question_ids: Record<string, string> | null;
  facts: unknown;
  suggested: Array<QuestionOutcome | null> | null;
  facts_attempts: number;
  facts_checked_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
};

export async function initializeMatchCardStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS match_cards (
      id BIGSERIAL PRIMARY KEY,
      chain_id INTEGER NOT NULL,
      contract TEXT NOT NULL,
      onchain_card_id NUMERIC,
      sport TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_match_id TEXT NOT NULL,
      title TEXT NOT NULL,
      event JSONB NOT NULL,
      layout JSONB NOT NULL,
      lock_time TIMESTAMPTZ NOT NULL,
      resolve_after TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','OPEN','RESOLVING','SETTLING','DONE','REFUNDING','CANCELLED','FAILED')),
      questions_added INTEGER NOT NULL DEFAULT 0,
      verify_question_ids JSONB,
      facts JSONB,
      suggested JSONB,
      facts_attempts INTEGER NOT NULL DEFAULT 0,
      facts_checked_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (chain_id, contract, provider, provider_match_id)
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS match_cards_status_idx ON match_cards (chain_id, contract, status, lock_time)");
  await database.query("CREATE UNIQUE INDEX IF NOT EXISTS match_cards_onchain_idx ON match_cards (chain_id, contract, onchain_card_id) WHERE onchain_card_id IS NOT NULL");
}

export type NewMatchCard = { sport: string; provider: string; providerMatchId: string; title: string; event: CardEvent; layout: CardLayout; lockTime: Date; resolveAfter: Date };

/** Every game that already has a card on this contract (any status), as provider:matchId. */
export async function cardedMatches(chainId: number, contract: string): Promise<Set<string>> {
  const result = await database.query<{ provider: string; provider_match_id: string }>(
    "SELECT provider, provider_match_id FROM match_cards WHERE chain_id = $1 AND contract = $2",
    [chainId, contract.toLowerCase()],
  );
  return new Set(result.rows.map((row) => `${row.provider}:${row.provider_match_id}`));
}

/** Adds cards not already listed for this contract; returns how many were added. */
export async function insertMatchCards(chainId: number, contract: string, cards: readonly NewMatchCard[]): Promise<number> {
  let added = 0;
  for (const card of cards) {
    const result = await database.query(
      `INSERT INTO match_cards (chain_id, contract, sport, provider, provider_match_id, title, event, layout, lock_time, resolve_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (chain_id, contract, provider, provider_match_id) DO NOTHING`,
      [chainId, contract.toLowerCase(), card.sport, card.provider, card.providerMatchId, card.title, JSON.stringify(card.event), JSON.stringify(card.layout), card.lockTime, card.resolveAfter],
    );
    added += result.rowCount ?? 0;
  }
  return added;
}

export async function listMatchCards(chainId: number, contract: string, statuses: readonly MatchCardStatus[], limit = 1000): Promise<MatchCardRow[]> {
  const result = await database.query(
    `SELECT * FROM match_cards WHERE chain_id = $1 AND contract = $2 AND status = ANY($3::text[]) ORDER BY lock_time ASC LIMIT $4`,
    [chainId, contract.toLowerCase(), statuses, limit],
  );
  return result.rows as MatchCardRow[];
}

export async function getMatchCard(chainId: number, contract: string, id: string): Promise<MatchCardRow | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const result = await database.query(`SELECT * FROM match_cards WHERE chain_id = $1 AND contract = $2 AND id = $3`, [chainId, contract.toLowerCase(), id]);
  return (result.rows[0] as MatchCardRow | undefined) ?? null;
}

/** When the newest card for this contract was added (for spacing generator runs). */
export async function lastMatchCardAddedAt(chainId: number, contract: string): Promise<Date | null> {
  const result = await database.query(`SELECT MAX(created_at) AS at FROM match_cards WHERE chain_id = $1 AND contract = $2`, [chainId, contract.toLowerCase()]);
  return (result.rows[0]?.at as Date | null) ?? null;
}

export async function countLiveMatchCards(chainId: number, contract: string): Promise<number> {
  const result = await database.query(
    `SELECT COUNT(*)::int AS n FROM match_cards WHERE chain_id = $1 AND contract = $2 AND status IN ('PENDING','OPEN')`,
    [chainId, contract.toLowerCase()],
  );
  return Number(result.rows[0]?.n ?? 0);
}

type Patch = Partial<Pick<MatchCardRow, "onchain_card_id" | "status" | "questions_added" | "verify_question_ids" | "facts" | "suggested" | "facts_attempts" | "facts_checked_at" | "last_error">>;

export async function updateMatchCard(id: string, patch: Patch): Promise<void> {
  const keys = Object.keys(patch) as Array<keyof Patch>;
  if (!keys.length) return;
  const json = new Set(["verify_question_ids", "facts", "suggested"]);
  const sets = keys.map((key, i) => `${key} = $${i + 2}`).join(", ");
  const values = keys.map((key) => (json.has(key) && patch[key] !== null ? JSON.stringify(patch[key]) : patch[key]));
  await database.query(`UPDATE match_cards SET ${sets}, updated_at = NOW() WHERE id = $1`, [id, ...values]);
}

/**
 * Upcoming games the market generator already found (read only, no provider call): one row per game, from candidates
 * of the last three days whose market closes between `from` and `to`.
 */
export async function upcomingCandidateGames(sources: readonly string[], from: Date, to: Date): Promise<Array<{ source: string; matchId: string; proposal: Record<string, unknown> }>> {
  const result = await database.query(
    `SELECT DISTINCT ON (proposal->'resolutionRule'->>'sourceId', proposal->'resolutionRule'->'query'->>'matchId')
            proposal->'resolutionRule'->>'sourceId' AS source,
            proposal->'resolutionRule'->'query'->>'matchId' AS match_id,
            proposal
       FROM market_generation_candidates
      WHERE created_at > NOW() - INTERVAL '3 days'
        AND status <> 'EXPIRED'
        AND proposal->'resolutionRule'->>'sourceId' = ANY($1::text[])
        AND proposal->'resolutionRule'->'query'->>'matchId' IS NOT NULL
        AND (proposal->>'closesAt')::timestamptz BETWEEN $2 AND $3
      ORDER BY proposal->'resolutionRule'->>'sourceId', proposal->'resolutionRule'->'query'->>'matchId', created_at DESC`,
    [sources, from, to],
  );
  return result.rows.map((row) => ({ source: String(row.source), matchId: String(row.match_id), proposal: row.proposal as Record<string, unknown> }));
}

/** Dismisses generated single markets from these sources that are still waiting for approval; returns how many. */
export async function dismissReplacedCandidates(sources: readonly string[]): Promise<number> {
  const result = await database.query(
    `UPDATE market_generation_candidates SET status = 'DISMISSED'
      WHERE status = 'PENDING_REVIEW' AND proposal->'resolutionRule'->>'sourceId' = ANY($1::text[])`,
    [sources],
  );
  return result.rowCount ?? 0;
}

/** Whether a card with this on-chain number is on this contract (and open to comments: not pending or failed). */
export async function matchCardExists(chainId: number, contract: string, onchainCardId: string): Promise<boolean> {
  if (!/^\d{1,30}$/.test(onchainCardId)) return false;
  const result = await database.query(
    `SELECT 1 FROM match_cards WHERE chain_id = $1 AND contract = $2 AND onchain_card_id = $3 AND status NOT IN ('PENDING','FAILED') LIMIT 1`,
    [chainId, contract.toLowerCase(), onchainCardId],
  );
  return (result.rowCount ?? 0) > 0;
}
