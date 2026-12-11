import { createPublicClient, http, type Address } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { activeValidatorAddresses } from "./adminAuth.js";

/**
 * Track record (Milestone 4): every settled market, how often the crowd was right, the validators' votes, disputes
 * and how long settlement took. Everything comes from the on-chain event index (onchain_stats_events) plus one read
 * of each settled market's Verify question, cached forever in track_record_questions (a settled market never changes).
 *
 * The crowd's favourite is the side with more money staked when the market closed (Polymarket's "leading outcome").
 * A market counts towards the score only when it settled YES or NO, at least 2 wallets staked, and the two sides
 * were not exactly level. Refunds and invalid results stay in the list but not in the score.
 */

const YES = 1;
const NO = 2;
const LIST_LIMIT = 300;
const REFRESH_BATCH = 25;
const REFRESH_EVERY_MS = 60_000;

export type TrackRecordVote = { seat: number | null; wallet: string; outcome: "YES" | "NO" | "INVALID" | "UNRESOLVED"; txHash: string };

export type TrackRecordRow = {
  managerAddress: string;
  marketId: string;
  question: string;
  category: string;
  outcome: "YES" | "NO" | "INVALID" | "UNRESOLVED";
  settledAt: string;
  closesAt: string | null;
  txHash: string;
  yesStake: string;
  noStake: string;
  wallets: number;
  favourite: "YES" | "NO" | null;
  crowdRight: boolean | null;
  votes: TrackRecordVote[];
  decidedBy: string | null;
  disputed: boolean;
  disputeChangedResult: boolean | null;
};

export type TrackRecordSummary = {
  settled: number;
  scored: number;
  crowdRight: number;
  crowdRightPercent: number | null;
  byCategory: Array<{ category: string; scored: number; crowdRight: number; percent: number | null }>;
  disputes: number;
  disputesChanged: number;
  averageSettleSeconds: number | null;
};

type RawRow = {
  manager_address: string; market_id: string; outcome: number; settled_at: Date; tx_hash: string;
  question: string | null; category: string | null; closes_at: Date | null;
  yes_total: string | null; no_total: string | null; wallets: string | null;
  question_id: string | null; decided_by: number | null; disputed: boolean | null; challenged_outcome: number | null;
};

const OUTCOMES = ["UNRESOLVED", "YES", "NO", "INVALID"] as const;
const DECIDED_BY = [null, "VOTES", "SPLIT", "VOTING_DEADLINE", "DISPUTE_TIMEOUT"] as const;

export function outcomeName(value: number | null | undefined): TrackRecordRow["outcome"] {
  return OUTCOMES[Number(value)] ?? "UNRESOLVED";
}

/** Pure: the side with more money at close, or null when level or nobody staked. */
export function crowdFavourite(yesTotal: bigint, noTotal: bigint): "YES" | "NO" | null {
  if (yesTotal === noTotal) return null;
  return yesTotal > noTotal ? "YES" : "NO";
}

/** Pure: whether the crowd's favourite won, or null when this market doesn't count towards the score. */
export function crowdWasRight(outcome: number, yesTotal: bigint, noTotal: bigint, wallets: number): boolean | null {
  if (outcome !== YES && outcome !== NO) return null;
  if (wallets < 2) return null;
  const favourite = crowdFavourite(yesTotal, noTotal);
  if (!favourite) return null;
  return (favourite === "YES") === (outcome === YES);
}

function percent(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

/** Pure: the four headline numbers, from every settled row. */
export function summarize(rows: ReadonlyArray<Pick<TrackRecordRow, "category" | "crowdRight" | "disputed" | "disputeChangedResult" | "settledAt" | "closesAt">>): TrackRecordSummary {
  const scoredRows = rows.filter((row) => row.crowdRight !== null);
  const right = scoredRows.filter((row) => row.crowdRight === true).length;
  const categories = new Map<string, { scored: number; right: number }>();
  for (const row of scoredRows) {
    const entry = categories.get(row.category) ?? { scored: 0, right: 0 };
    entry.scored += 1;
    if (row.crowdRight) entry.right += 1;
    categories.set(row.category, entry);
  }
  const durations = rows
    .map((row) => (row.closesAt ? (Date.parse(row.settledAt) - Date.parse(row.closesAt)) / 1000 : NaN))
    .filter((seconds) => Number.isFinite(seconds) && seconds >= 0);
  return {
    settled: rows.length,
    scored: scoredRows.length,
    crowdRight: right,
    crowdRightPercent: percent(right, scoredRows.length),
    byCategory: [...categories.entries()]
      .map(([category, value]) => ({ category, scored: value.scored, crowdRight: value.right, percent: percent(value.right, value.scored) }))
      .sort((a, b) => b.scored - a.scored || a.category.localeCompare(b.category)),
    disputes: rows.filter((row) => row.disputed).length,
    disputesChanged: rows.filter((row) => row.disputed && row.disputeChangedResult === true).length,
    averageSettleSeconds: durations.length ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length) : null,
  };
}

/**
 * The settled-market history lives in onchain_stats_events, which the on-chain stats indexer creates when it
 * first starts (ONCHAIN_STATS_INDEXER_ENABLED=true). Until then the track record is empty, not an error.
 */
export async function statsIndexExists(): Promise<boolean> {
  const result = await database.query<{ ok: boolean }>("SELECT to_regclass('public.onchain_stats_events') IS NOT NULL AS ok");
  return result.rows[0]?.ok === true;
}

let missingIndexLogged = false;

let tableReady: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  tableReady ??= database.query(`
    CREATE TABLE IF NOT EXISTS track_record_questions (
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      market_id NUMERIC(78, 0) NOT NULL,
      question_id NUMERIC(78, 0),
      decided_by SMALLINT,
      disputed BOOLEAN,
      challenged_outcome SMALLINT,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (chain_id, manager_address, market_id)
    )`).then(() => undefined, (error) => { tableReady = null; throw error; });
  return tableReady;
}

const managerAbi = [
  { type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "verifyQuestionId", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }] },
] as const;
const verifyAbi = [{
  type: "function", name: "getQuestion", stateMutability: "view", inputs: [{ name: "questionId", type: "uint256" }],
  outputs: [{
    type: "tuple",
    components: [
      { name: "requester", type: "address" }, { name: "ref", type: "uint256" }, { name: "challengePeriod", type: "uint64" },
      { name: "askedAt", type: "uint64" }, { name: "proposedAt", type: "uint64" }, { name: "disputeFiledAt", type: "uint64" },
      { name: "finalizedAt", type: "uint64" }, { name: "status", type: "uint8" }, { name: "outcome", type: "uint8" },
      { name: "decidedBy", type: "uint8" }, { name: "disputed", type: "bool" }, { name: "challengedOutcome", type: "uint8" },
      { name: "evidenceHash", type: "bytes32" }, { name: "disputeEvidenceHash", type: "bytes32" },
    ],
  }],
}] as const;

let lastRefresh = 0;
let refreshing: Promise<void> | null = null;

/**
 * Reads the Verify question of settled markets not yet cached (at most 25 per call, at most once a minute).
 * Older managers (before version 5) have no Verify: they are cached with no question, so they are read only once.
 * A failed read is retried on a later call. Never throws.
 */
export function refreshTrackRecordQuestions(now = Date.now()): Promise<void> {
  if (refreshing) return refreshing;
  if (now - lastRefresh < REFRESH_EVERY_MS) return Promise.resolve();
  lastRefresh = now;
  refreshing = (async () => {
    try {
      await ensureTable();
      if (!await statsIndexExists()) return;
      const pending = await database.query<{ manager_address: string; market_id: string }>(
        `SELECT f.manager_address, f.market_id::text
           FROM onchain_stats_events f
          WHERE f.chain_id = $1 AND f.event_name = 'MarketFinalized'
            AND NOT EXISTS (SELECT 1 FROM track_record_questions q
                             WHERE q.chain_id = f.chain_id AND q.manager_address = f.manager_address AND q.market_id = f.market_id)
          ORDER BY f.block_number DESC LIMIT $2`,
        [NETWORK.chainId, REFRESH_BATCH],
      );
      if (!pending.rows.length) return;
      const client = createPublicClient({ transport: http(getRpcUrl()) });
      const verifyOf = new Map<string, Address | null>();
      for (const row of pending.rows) {
        try {
          const manager = row.manager_address as Address;
          if (!verifyOf.has(manager)) {
            const verify = await client.readContract({ address: manager, abi: managerAbi, functionName: "verify" })
              .then((value) => (/^0x0{40}$/i.test(value) ? null : value), () => null);
            verifyOf.set(manager, verify);
          }
          const verify = verifyOf.get(manager) ?? null;
          let questionId: bigint | null = null;
          let question: { decidedBy: number; disputed: boolean; challengedOutcome: number } | null = null;
          if (verify) {
            questionId = await client.readContract({ address: manager, abi: managerAbi, functionName: "verifyQuestionId", args: [BigInt(row.market_id)] });
            if (questionId !== 0n) question = await client.readContract({ address: verify, abi: verifyAbi, functionName: "getQuestion", args: [questionId] });
            else questionId = null;
          }
          await database.query(
            `INSERT INTO track_record_questions (chain_id, manager_address, market_id, question_id, decided_by, disputed, challenged_outcome)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
            [NETWORK.chainId, row.manager_address, row.market_id, questionId?.toString() ?? null,
              question ? Number(question.decidedBy) : null, question ? question.disputed : null, question ? Number(question.challengedOutcome) : null],
          );
        } catch (error) {
          console.error(`Track record: could not read market ${row.market_id}:`, error instanceof Error ? error.message : "Unknown error");
        }
      }
    } catch (error) {
      console.error("Track record refresh failed:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

function seatOf(wallet: string): number | null {
  const index = activeValidatorAddresses().findIndex((validator) => validator.toLowerCase() === wallet.toLowerCase());
  return index < 0 ? null : index + 1;
}

export type TrackRecordIndex = "READY" | "NOT_STARTED";

/**
 * Every settled normal market (newest first, up to 300 in the list) and the headline numbers over all of them.
 * index says whether the on-chain event index exists yet: NOT_STARTED means an empty record, never an error.
 */
export async function getTrackRecord(filter: { category?: string; month?: string; disputedOnly?: boolean } = {}): Promise<{ summary: TrackRecordSummary; markets: TrackRecordRow[]; index: TrackRecordIndex }> {
  // The question cache only adds "decided by" and dispute details; without it the list still shows.
  const questionsReady = await ensureTable().then(() => true, (error: unknown) => {
    console.error("Track record: question cache table unavailable:", error instanceof Error ? error.message : "Unknown error");
    return false;
  });
  if (!await statsIndexExists()) {
    if (!missingIndexLogged) {
      missingIndexLogged = true;
      console.warn("Track record: onchain_stats_events does not exist yet, so the track record is empty. It is created when the on-chain stats indexer starts (ONCHAIN_STATS_INDEXER_ENABLED=true).");
    }
    return { summary: summarize([]), markets: [], index: "NOT_STARTED" };
  }
  if (questionsReady) void refreshTrackRecordQuestions();
  const raw = await database.query<RawRow>(
    `WITH finalized AS (
       SELECT DISTINCT ON (manager_address, market_id) manager_address, market_id, outcome, block_timestamp, tx_hash
         FROM onchain_stats_events
        WHERE chain_id = $1 AND event_name = 'MarketFinalized'
        ORDER BY manager_address, market_id, block_number DESC, log_index DESC
     ), stakes AS (
       SELECT manager_address, market_id,
              SUM(gross_amount) FILTER (WHERE yes_side IS TRUE)::text AS yes_total,
              SUM(gross_amount) FILTER (WHERE yes_side IS FALSE)::text AS no_total,
              COUNT(DISTINCT wallet_address)::text AS wallets
         FROM onchain_stats_events
        WHERE chain_id = $1 AND event_name = 'Staked'
        GROUP BY manager_address, market_id
     )
     SELECT f.manager_address, f.market_id::text, f.outcome, f.block_timestamp AS settled_at, f.tx_hash,
            p.question, p.category, p."closesAt" AS closes_at,
            s.yes_total, s.no_total, s.wallets,
            ${questionsReady
              ? "q.question_id::text, q.decided_by, q.disputed, q.challenged_outcome"
              : "NULL::text AS question_id, NULL::smallint AS decided_by, NULL::boolean AS disputed, NULL::smallint AS challenged_outcome"}
       FROM finalized f
       LEFT JOIN stakes s ON s.manager_address = f.manager_address AND s.market_id = f.market_id
       ${questionsReady ? "LEFT JOIN track_record_questions q ON q.chain_id = $1 AND q.manager_address = f.manager_address AND q.market_id = f.market_id" : ""}
       LEFT JOIN LATERAL (
         SELECT question, category, "closesAt" FROM market_proposals
          WHERE onchain_chain_id = $1 AND lower(onchain_manager_address) = f.manager_address AND onchain_market_id = f.market_id::text
          LIMIT 1
       ) p ON TRUE
      ORDER BY f.block_timestamp DESC`,
    [NETWORK.chainId],
  );

  const rows: TrackRecordRow[] = raw.rows.map((row) => {
    const yes = BigInt(row.yes_total ?? "0");
    const no = BigInt(row.no_total ?? "0");
    const wallets = Number(row.wallets ?? 0);
    const disputed = row.disputed === true;
    return {
      managerAddress: row.manager_address,
      marketId: row.market_id,
      question: row.question ?? `Market #${row.market_id}`,
      category: row.category ?? "Other",
      outcome: outcomeName(row.outcome),
      settledAt: new Date(row.settled_at).toISOString(),
      closesAt: row.closes_at ? new Date(row.closes_at).toISOString() : null,
      txHash: row.tx_hash,
      yesStake: yes.toString(),
      noStake: no.toString(),
      wallets,
      favourite: wallets > 0 ? crowdFavourite(yes, no) : null,
      crowdRight: crowdWasRight(Number(row.outcome), yes, no, wallets),
      votes: [],
      decidedBy: row.decided_by === null ? null : (DECIDED_BY[row.decided_by] ?? null),
      disputed,
      disputeChangedResult: disputed && row.challenged_outcome !== null ? row.challenged_outcome !== Number(row.outcome) : null,
    };
  });

  const summary = summarize(rows);
  const month = filter.month && /^\d{4}-\d{2}$/.test(filter.month) ? filter.month : null;
  const listed = rows
    .filter((row) => !filter.category || row.category.toLowerCase() === filter.category.toLowerCase())
    .filter((row) => !month || row.settledAt.slice(0, 7) === month)
    .filter((row) => !filter.disputedOnly || row.disputed)
    .slice(0, LIST_LIMIT);

  // Votes for the listed markets: each validator's latest vote on the market's Verify question.
  const keyed = raw.rows.filter((row) => row.question_id !== null);
  const wanted = new Set(listed.map((row) => `${row.managerAddress}:${row.marketId}`));
  const pairs = keyed.filter((row) => wanted.has(`${row.manager_address}:${row.market_id}`));
  if (pairs.length) {
    // Votes are extra detail: if they can't be read, the list still shows (as "Votes not recorded").
    const votes = await database.query<{ manager_address: string; question_id: string; wallet_address: string; outcome: number; tx_hash: string }>(
      `SELECT DISTINCT ON (manager_address, market_id, wallet_address) manager_address, market_id::text AS question_id, wallet_address, outcome, tx_hash
         FROM onchain_stats_events
        WHERE chain_id = $1 AND event_name = 'VoteSubmitted'
          AND (manager_address, market_id::text) IN (SELECT * FROM unnest($2::text[], $3::text[]))
        ORDER BY manager_address, market_id, wallet_address, block_number DESC, log_index DESC`,
      [NETWORK.chainId, pairs.map((row) => row.manager_address), pairs.map((row) => row.question_id!)],
    ).catch((error: unknown) => {
      console.error("Track record: could not read validator votes:", error instanceof Error ? error.message : "Unknown error");
      return { rows: [] as Array<{ manager_address: string; question_id: string; wallet_address: string; outcome: number; tx_hash: string }> };
    });
    const questionOf = new Map(pairs.map((row) => [`${row.manager_address}:${row.market_id}`, row.question_id!]));
    for (const row of listed) {
      const questionId = questionOf.get(`${row.managerAddress}:${row.marketId}`);
      if (!questionId) continue;
      row.votes = votes.rows
        .filter((vote) => vote.manager_address === row.managerAddress && vote.question_id === questionId)
        .map((vote) => ({ seat: seatOf(vote.wallet_address), wallet: vote.wallet_address, outcome: outcomeName(vote.outcome), txHash: vote.tx_hash }))
        .sort((a, b) => (a.seat ?? 99) - (b.seat ?? 99));
    }
  }

  return { summary, markets: listed, index: "READY" };
}
