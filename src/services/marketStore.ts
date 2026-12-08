import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { getEvmChain } from "../config/chainRegistry.js";
import type { MarketProposalInput } from "./marketValidation.js";
import { currentContractCondition, managerScope } from "./currentContract.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";

export type ProposalStatus = "PENDING_APPROVAL" | "CHANGES_REQUESTED" | "APPROVED" | "REJECTED";

export type StoredMarketProposal = MarketProposalInput & {
  id: string;
  walletAddress?: string | null;
  status: ProposalStatus;
  submittedAt: string;
  onchainMarketId?: string | null;
  onchainTxHash?: string | null;
  onchainManagerAddress?: string | null;
  onchainChainId?: number | null;
  origin: "MANUAL" | "AUTOMATED";
  visibility: "PRIVATE" | "PUBLIC";
  /** The reviewer's reason when changes were requested or the proposal was rejected. Not included in public listings. */
  reviewNote?: string | null;
  /** When a reviewer asked for changes. The proposer has a limited time from this moment to resubmit. */
  changesRequestedAt?: string | null;
  /** OWNER: reviewed by people. BOT: a Regional creator proposal, pre-checked by the bot, approved only by the owner. */
  reviewPath?: "OWNER" | "BOT";
  /** When the bot's pre-check passed (BOT proposals only); the proposal then waits for the owner. */
  botCheckedAt?: string | null;
  /** Pinned by the owner as a headline market (shown first on the Markets page), or null. */
  headlineAt?: string | null;
};

type MarketProposalRow = {
  id: string;
  walletAddress: string | null;
  question: string;
  description: string;
  category: string;
  sport?: MarketProposalInput["sport"];
  closesAt: string | Date;
  resolvesAt: string | Date;
  resolutionRule: MarketProposalInput["resolutionRule"];
  status: StoredMarketProposal["status"];
  submittedAt: string | Date;
  onchain_market_id?: string | null;
  onchain_tx_hash?: string | null;
  onchain_manager_address?: string | null;
  onchain_chain_id?: number | null;
  origin?: "MANUAL" | "AUTOMATED";
  visibility?: "PRIVATE" | "PUBLIC";
  review_note?: string | null;
  changes_requested_at?: string | Date | null;
  review_path?: "OWNER" | "BOT";
  bot_checked_at?: string | Date | null;
  headline_at?: string | Date | null;
};

function normalizeMarketCategory(category: string): MarketProposalInput["category"] {
  if (category === "Crypto" || category === "Digital Assets") return "Digital Assets";
  if (category === "Sports" || category === "Economics" || category === "RWA" || category === "Regional") return category;
  throw new Error(`Unsupported stored market category: ${category}`);
}

function mapProposal(row: MarketProposalRow, options: { includeReview?: boolean } = {}): StoredMarketProposal {
  const includeReview = options.includeReview ?? true;
  return {
    id: row.id,
    walletAddress: row.walletAddress,
    question: row.question,
    description: row.description,
    category: normalizeMarketCategory(row.category),
    ...(row.sport ? { sport: row.sport } : {}),
    closesAt: new Date(row.closesAt).toISOString(),
    resolvesAt: new Date(row.resolvesAt).toISOString(),
    resolutionRule:
      typeof row.resolutionRule === "string"
        ? JSON.parse(row.resolutionRule)
        : row.resolutionRule,
    status: row.status,
    submittedAt: new Date(row.submittedAt).toISOString(),
    onchainMarketId: row.onchain_market_id ?? null,
    onchainTxHash: row.onchain_tx_hash ?? null,
    onchainManagerAddress: row.onchain_manager_address ?? null,
    onchainChainId: row.onchain_chain_id ?? null,
    origin: row.origin ?? "MANUAL",
    visibility: row.visibility ?? "PRIVATE",
    reviewPath: row.review_path ?? "OWNER",
    botCheckedAt: row.bot_checked_at ? new Date(row.bot_checked_at).toISOString() : null,
    headlineAt: row.headline_at ? new Date(row.headline_at).toISOString() : null,
    ...(includeReview
      ? {
          reviewNote: row.review_note ?? null,
          changesRequestedAt: row.changes_requested_at ? new Date(row.changes_requested_at).toISOString() : null,
        }
      : {}),
  };
}

export async function initializeMarketStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_proposals (
      id UUID PRIMARY KEY,
      question TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      "closesAt" TIMESTAMPTZ NOT NULL,
      "resolvesAt" TIMESTAMPTZ NOT NULL,
      "resolutionRule" JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
        CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
      "submittedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query(`
    ALTER TABLE market_proposals
    ADD COLUMN IF NOT EXISTS "walletAddress" TEXT
  `);
  // Automated proposals have no submitting wallet; preserve compatibility with
  // databases created by earlier schemas where this column was NOT NULL.
  await database.query(`
    ALTER TABLE market_proposals
    ALTER COLUMN "walletAddress" DROP NOT NULL
  `);
  await database.query(`
    ALTER TABLE market_proposals
      ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'MANUAL',
      ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'PRIVATE'
  `);
  await database.query(`
    ALTER TABLE market_proposals DROP CONSTRAINT IF EXISTS market_proposals_origin_check
  `);
  await database.query(`
    ALTER TABLE market_proposals ADD CONSTRAINT market_proposals_origin_check
      CHECK (origin IN ('MANUAL', 'AUTOMATED'))
  `);
  await database.query(`
    ALTER TABLE market_proposals DROP CONSTRAINT IF EXISTS market_proposals_visibility_check
  `);
  await database.query(`
    ALTER TABLE market_proposals ADD CONSTRAINT market_proposals_visibility_check
      CHECK (visibility IN ('PRIVATE', 'PUBLIC'))
  `);
  await database.query(`
    ALTER TABLE market_proposals
    ADD COLUMN IF NOT EXISTS sport TEXT
  `);
  await database.query(`
    ALTER TABLE market_proposals
      ADD COLUMN IF NOT EXISTS onchain_market_id TEXT,
      ADD COLUMN IF NOT EXISTS onchain_tx_hash TEXT,
      ADD COLUMN IF NOT EXISTS onchain_manager_address TEXT,
      ADD COLUMN IF NOT EXISTS onchain_chain_id INTEGER
  `);
  // Review workflow: a reviewer can send a proposal back with a reason (CHANGES_REQUESTED).
  await database.query(`
    ALTER TABLE market_proposals
      ADD COLUMN IF NOT EXISTS review_note TEXT,
      ADD COLUMN IF NOT EXISTS changes_requested_at TIMESTAMPTZ
  `);
  // Regional creator proposals are decided by the bot (BOT); everything else by the owner (OWNER).
  await database.query(`
    ALTER TABLE market_proposals
      ADD COLUMN IF NOT EXISTS review_path TEXT NOT NULL DEFAULT 'OWNER'
  `);
  // When the bot finished its pre-check of a Regional creator proposal (it then waits for the owner).
  await database.query(`
    ALTER TABLE market_proposals
      ADD COLUMN IF NOT EXISTS bot_checked_at TIMESTAMPTZ
  `);
  // Headline markets: the owner pins up to MAX_HEADLINE_MARKETS live markets to the top of the Markets page.
  await database.query(`
    ALTER TABLE market_proposals
      ADD COLUMN IF NOT EXISTS headline_at TIMESTAMPTZ
  `);
  await database.query(`
    ALTER TABLE market_proposals DROP CONSTRAINT IF EXISTS market_proposals_review_path_check
  `);
  await database.query(`
    ALTER TABLE market_proposals ADD CONSTRAINT market_proposals_review_path_check
      CHECK (review_path IN ('OWNER', 'BOT'))
  `);
  await database.query(`
    ALTER TABLE market_proposals DROP CONSTRAINT IF EXISTS market_proposals_status_check
  `);
  await database.query(`
    ALTER TABLE market_proposals ADD CONSTRAINT market_proposals_status_check
      CHECK (status IN ('PENDING_APPROVAL', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED'))
  `);
  // Fail closed on startup: stored metadata alone is not proof of a valid on-chain
  // publication. Public visibility is set only by the publication route after it
  // verifies the receipt, manager, MarketCreated event, and actual market type.
  await database.query("DROP INDEX IF EXISTS market_proposals_onchain_tx_hash_unique");
  await database.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS market_proposals_onchain_tx_hash_unique
    ON market_proposals (onchain_chain_id, onchain_tx_hash)
    WHERE onchain_tx_hash IS NOT NULL AND onchain_chain_id IS NOT NULL
  `);
  await database.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS market_proposals_onchain_market_unique
    ON market_proposals (onchain_chain_id, lower(onchain_manager_address), onchain_market_id)
    WHERE onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
  `);
  // Canonical per-chain records: one proposal may be published on multiple mainnets.
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_chain_publications (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL CHECK (chain_id > 0),
      manager_address TEXT NOT NULL CHECK (manager_address ~ '^0x[0-9a-fA-F]{40}
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_publish_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      status TEXT NOT NULL CHECK (status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED', 'FAILED')),
      transaction_hash TEXT,
      market_id TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address, attempt_number)
    )
  `);
  await database.query(`ALTER TABLE market_publish_attempts DROP CONSTRAINT IF EXISTS market_publish_attempts_chain_id_check`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_publish_attempts_recovery_idx
    ON market_publish_attempts (chain_id, manager_address, status, proposal_id)
    WHERE status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED')
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_store_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function createMarketProposal(
  input: MarketProposalInput,
  walletAddress: string,
  client?: PoolClient,
  reviewPath: "OWNER" | "BOT" = "OWNER",
): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
  (id, question, description, category, sport, "closesAt", "resolvesAt",
   "resolutionRule", "walletAddress", status, review_path)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10)
 RETURNING *`,
    [
  randomUUID(),
  input.question,
  input.description,
  input.category,
  input.sport ?? null,
  input.closesAt,
  input.resolvesAt,
  JSON.stringify(input.resolutionRule),
  walletAddress.toLowerCase(),
  reviewPath,
],
  );

  return mapProposal(result.rows[0]);
}

/** API-ingested markets are private and await approval by one authorized market maker. */
export async function createAutomatedMarketProposal(input: MarketProposalInput, client?: PoolClient): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
      (id, question, description, category, sport, "closesAt", "resolvesAt",
       "resolutionRule", "walletAddress", status, origin, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'PENDING_APPROVAL', 'AUTOMATED', 'PRIVATE')
     RETURNING *`,
    [randomUUID(), input.question, input.description, input.category, input.sport ?? null,
      input.closesAt, input.resolvesAt, JSON.stringify(input.resolutionRule)],
  );
  return mapProposal(result.rows[0]);
}

/** Approval of an automated API market is owner-only (enforced by the owner-only guard); rejection is open to market makers. */
export async function decideAutomatedMarketProposal(
  id: string,
  decision: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'AUTOMATED'
        AND status = 'PENDING_APPROVAL'
        AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
      RETURNING *`,
    [id, decision],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listAutomatedMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'AUTOMATED' AND visibility = 'PRIVATE' AND ${currentContractCondition("", options)}
      ORDER BY "submittedAt" DESC`,
  );
  return result.rows.map((row) => mapProposal(row));
}

export async function updateOwnedMarketProposal(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND lower("walletAddress") = lower($2)
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * A reviewer sends a pending proposal back to its proposer with a reason. For a paid proposal the
 * fee stays in escrow. The proposer then has a limited time to resubmit (see resubmitProposalAfterChanges).
 */
export async function requestProposalChanges(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'CHANGES_REQUESTED',
            review_note = $2,
            changes_requested_at = NOW(),
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL'
        AND onchain_tx_hash IS NULL
        AND onchain_market_id IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * The proposer's edit after a change request. It succeeds only for the wallet that submitted the
 * proposal, only while it is waiting for changes, and only inside the allowed time window, so a
 * paid proposal can never be edited after approval or rejection, or after the window has closed.
 */
export async function resubmitProposalAfterChanges(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
  windowMs: number,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND origin = 'MANUAL'
       AND lower("walletAddress") = lower($2)
       AND status = 'CHANGES_REQUESTED'
       AND changes_requested_at > NOW() - ($10::double precision * INTERVAL '1 millisecond')
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
      windowMs,
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Attach a reviewer's reason to a rejected proposal (or one waiting for changes). */
export async function setProposalReviewNote(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET review_note = $2
      WHERE id = $1
        AND status IN ('REJECTED', 'CHANGES_REQUESTED')
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Change requests that were not answered within the window. Oldest first, a small batch at a time. */
export async function listExpiredChangeRequests(windowMs: number, limit = 20): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'MANUAL'
        AND status = 'CHANGES_REQUESTED'
        AND changes_requested_at <= NOW() - ($1::double precision * INTERVAL '1 millisecond')
      ORDER BY changes_requested_at ASC
      LIMIT $2`,
    [windowMs, Math.max(1, Math.min(100, Math.floor(limit)))],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Close an unanswered change request that has no escrowed fee (a market maker's own proposal). */
export async function closeExpiredChangeRequest(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED',
            review_note = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND status = 'CHANGES_REQUESTED'
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE origin = 'MANUAL' AND ${currentContractCondition("", options)} ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

/** Approved proposals of either origin, exposed only to the owner for evidence collection. */
export async function listApprovedMarketProposalsForEvidence(): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE status = 'APPROVED' AND ${currentContractCondition()}
      ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function getMarketProposal(
  id: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [id],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Safety ceiling for one read of the published markets. */
export const MAX_PUBLISHED_MARKETS = 5000;

/**
 * Published markets on the current contract that have closed in the last `days` days and have no recorded
 * finalization yet: the ones validators may still need to vote on. The validator page reads only these from
 * the chain instead of scanning every market. Newest closing time first, at most 200.
 */
export async function listMarketsAwaitingResult(options: { days?: number; manager?: string | null } = {}): Promise<Array<{ marketId: string; closesAt: string }>> {
  const days = Math.min(60, Math.max(1, Math.trunc(Number(options.days ?? 14)) || 14));
  // The caller names the contract it reads (the site sends its own), so the market numbers always belong to it.
  const manager = typeof options.manager === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.manager.trim()) ? options.manager.trim().toLowerCase() : null;
  const values: unknown[] = [days];
  if (manager) values.push(manager);
  const contractFilter = manager ? "lower(p.onchain_manager_address) = $2" : currentContractCondition("p");
  const result = await database.query<{ onchain_market_id: string; closesAt: Date | string }>(
    `SELECT p.onchain_market_id, p."closesAt"
     FROM market_proposals p
     WHERE p.status = 'APPROVED'
       AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p.onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND p.onchain_chain_id = ${NETWORK.chainId}
       AND p.visibility = 'PUBLIC'
       AND ${contractFilter}
       AND p."closesAt" <= NOW()
       AND p."closesAt" > NOW() - make_interval(days => $1)
       AND NOT EXISTS (
         SELECT 1 FROM market_lifecycle_transactions t
         WHERE t.chain_id = ${NETWORK.chainId}
           AND t.manager_address = lower(p.onchain_manager_address)
           AND t.market_id = p.onchain_market_id
           AND t.transaction_type = 'FINALIZATION'
       )
     ORDER BY p."closesAt" DESC
     LIMIT 200`,
    values,
  );
  return result.rows.map((row) => ({
    marketId: String(row.onchain_market_id),
    closesAt: new Date(row.closesAt).toISOString(),
  }));
}

export async function listPublishedMarkets(options: { limit?: number; category?: string } = {}): Promise<
  StoredMarketProposal[]
> {
  const filters = [
    "status = 'APPROVED'",
    "onchain_market_id ~ '^[1-9][0-9]*$'",
    "onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'",
    "onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'",
    `onchain_chain_id = ${NETWORK.chainId}`,
    "visibility = 'PUBLIC'",
    currentContractCondition("", { includeStale: true }),
  ];
  const values: unknown[] = [];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(category) = ${parameter} OR LOWER(category) = 'crypto' OR LOWER(category) = 'digital assets')`
      : `LOWER(category) = ${parameter}`);
  }

  // Always bounded. Callers ask for what they need: the developer API pages 100 at a time, the
  // website's list and the workers read every published market (up to a high safety ceiling).
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested)))
    : 100;
  values.push(limit);
  const limitClause = `LIMIT $${values.length}`;

  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE ${filters.join("\n       AND ")}
     ORDER BY "submittedAt" DESC
     ${limitClause}`,
    values,
  );

  // Public listings never carry a reviewer's private note.
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch one already-published market without loading the complete public catalogue. */
export async function getPublishedMarketByOnchainId(marketId: string): Promise<
  StoredMarketProposal | undefined
> {
  // Market numbers restart on each new contract, so only the current contract's market with this number is returned.
  const scope = managerScope(undefined, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE status = 'APPROVED'
       AND onchain_market_id = $1
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_chain_id = ${NETWORK.chainId}
       AND visibility = 'PUBLIC'${scope.sql}
     ORDER BY "submittedAt" DESC
     LIMIT 1`,
    [marketId, ...scope.values],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}

export async function recordOnchainPublication(input: {
  id: string;
  marketId: string;
  txHash: string;
  managerAddress: string;
  chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const existing = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (!existing.rows[0]) return undefined;
  const row = existing.rows[0] as MarketProposalRow & {
    onchain_tx_hash?: string | null;
    onchain_market_id?: string | null;
  };
  if (row.onchain_tx_hash) {
    if (row.onchain_tx_hash.toLowerCase() === input.txHash.toLowerCase() &&
        row.onchain_market_id === input.marketId) {
      return mapProposal(row);
    }
    throw new Error("Proposal already has a recorded on-chain publication.");
  }

  let result;
  try {
    result = await database.query<MarketProposalRow>(
      `UPDATE market_proposals
       SET onchain_market_id = $2,
           onchain_tx_hash = $3,
           onchain_manager_address = $4,
           onchain_chain_id = $5,
           visibility = CASE WHEN status = 'APPROVED' AND $5 = ${NETWORK.chainId} THEN 'PUBLIC' ELSE 'PRIVATE' END
       WHERE id = $1 AND status = 'APPROVED' AND onchain_tx_hash IS NULL
       RETURNING *`,
      [input.id, input.marketId, input.txHash.toLowerCase(), input.managerAddress.toLowerCase(), input.chainId],
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal.");
    }
    throw error;
  }
  if (result.rows[0]) return mapProposal(result.rows[0]);

  const latest = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (latest.rows[0]) {
    const latestRow = latest.rows[0] as MarketProposalRow & { onchain_tx_hash?: string | null; onchain_market_id?: string | null };
    if (latestRow.onchain_tx_hash?.toLowerCase() === input.txHash.toLowerCase() &&
        latestRow.onchain_market_id === input.marketId) return mapProposal(latestRow);
    if (latestRow.onchain_tx_hash) throw new Error("Proposal already has a recorded on-chain publication.");
  }
  return undefined;
}

export async function listMarketProposalsByWallet(
  walletAddress: string,
): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE "walletAddress" = $1
     ORDER BY "submittedAt" DESC`,
    [walletAddress.toLowerCase()],
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function updateMarketProposalStatus(
  id: string,
  status: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET status = $2,
         visibility = 'PRIVATE'
     WHERE id = $1
       AND status = 'PENDING_APPROVAL'
       AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
     RETURNING *`,
    [id, status],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}


export type MarketPublicationAttemptStatus =
  | "PREPARED"
  | "SUBMITTED"
  | "RECONCILIATION_REQUIRED"
  | "PUBLISHED"
  | "FAILED";

export type MarketPublicationAttempt = {
  id: number;
  proposalId: string;
  chainId: number;
  managerAddress: string;
  attemptNumber: number;
  status: MarketPublicationAttemptStatus;
  transactionHash: string | null;
  marketId: string | null;
  failureReason: string | null;
};

type MarketPublicationAttemptRow = {
  id: number;
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  attempt_number: number;
  status: MarketPublicationAttemptStatus;
  transaction_hash: string | null;
  market_id: string | null;
  failure_reason: string | null;
};

function mapPublicationAttempt(row: MarketPublicationAttemptRow): MarketPublicationAttempt {
  return {
    id: Number(row.id),
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    transactionHash: row.transaction_hash,
    marketId: row.market_id,
    failureReason: row.failure_reason,
  };
}

/** One-time compatibility migration: legacy approved proposals may have been broadcast before attempts were tracked. */
export async function seedLegacyMarketPublicationAttempts(input: {
  chainId: number;
  managerAddress: string;
}): Promise<number> {
  if (input.chainId !== 42421) throw new Error("Legacy publication reconciliation is restricted to Enugu testnet (42421).");
  const client = await database.connect();
  const migrationKey = `legacy_market_publication_attempts_${input.chainId}_${input.managerAddress.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const seeded = await client.query(
      `INSERT INTO market_publish_attempts
        (proposal_id, chain_id, manager_address, attempt_number, status, failure_reason)
       SELECT id, $1, lower($2), 1, 'RECONCILIATION_REQUIRED',
              'Legacy proposal: verify prior on-chain publication before retrying.'
         FROM market_proposals
        WHERE status = 'APPROVED'
          AND onchain_tx_hash IS NULL
          AND onchain_market_id IS NULL
       ON CONFLICT (proposal_id, chain_id, manager_address, attempt_number) DO NOTHING
       RETURNING id`,
      [input.chainId, input.managerAddress],
    );
    await client.query("COMMIT");
    return seeded.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired testnet V3 manager: the only contract that had markets broadcast before attempts were tracked. */
export const LEGACY_V3_MANAGER_ADDRESS = "0x1cdc838bff36b3af7b4af0243bc01f3c3ae319d3";
export const LEGACY_SEED_REASON = "Legacy proposal: verify prior on-chain publication before retrying.";
export const DROPPED_BACKLOG_REASON = "Set aside: marked by the retired V3 safety step for a newer contract; never sent on-chain.";

/**
 * One-time repair (owner's decision, 2 Dec 2026). When testnet moved to Markets V5, the V3-only legacy seeding also ran
 * for the V5 address and marked every approved-but-unpublished proposal "verify before retrying", so none could be
 * published. Nothing was ever sent to V5 for them. Generated (AUTOMATED) proposals in that backlog are set aside
 * (REJECTED, private) and never published; a person's proposal keeps its approval and is simply retried. Their seeded
 * attempts are closed as FAILED. Never touches the V3 address, and runs once per chain and manager.
 */
export async function dropWronglySeededBacklog(input: { chainId: number; managerAddress: string }): Promise<{ dropped: number; retried: number }> {
  const manager = input.managerAddress.toLowerCase();
  if (manager === LEGACY_V3_MANAGER_ADDRESS) return { dropped: 0, retried: 0 };
  const client = await database.connect();
  const migrationKey = `drop_wrongly_seeded_backlog_${input.chainId}_${manager}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return { dropped: 0, retried: 0 };
    }
    const closed = await client.query(
      `UPDATE market_publish_attempts SET status = 'FAILED', failure_reason = $4, updated_at = NOW()
        WHERE chain_id = $1 AND manager_address = $2 AND status = 'RECONCILIATION_REQUIRED'
          AND transaction_hash IS NULL AND failure_reason = $3
        RETURNING proposal_id`,
      [input.chainId, manager, LEGACY_SEED_REASON, DROPPED_BACKLOG_REASON],
    );
    const ids = closed.rows.map((row: { proposal_id: string }) => row.proposal_id);
    const dropped = ids.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals SET status = 'REJECTED', visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND origin = 'AUTOMATED' AND status = 'APPROVED'
          AND onchain_tx_hash IS NULL AND onchain_market_id IS NULL`,
      [ids],
    );
    await client.query("COMMIT");
    const droppedCount = Number(dropped.rowCount ?? 0);
    return { dropped: droppedCount, retried: ids.length - droppedCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getLatestMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt | undefined> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `SELECT id, proposal_id, chain_id, manager_address, attempt_number, status,
            transaction_hash, market_id, failure_reason
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
      ORDER BY attempt_number DESC LIMIT 1`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  return result.rows[0] ? mapPublicationAttempt(result.rows[0]) : undefined;
}

/** Create a durable PREPARED record before the wallet client can broadcast a transaction. */
export async function createMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `INSERT INTO market_publish_attempts
       (proposal_id, chain_id, manager_address, attempt_number, status)
     SELECT $1, $2, lower($3), COALESCE(MAX(attempt_number), 0) + 1, 'PREPARED'
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
     RETURNING id, proposal_id, chain_id, manager_address, attempt_number, status,
               transaction_hash, market_id, failure_reason`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  if (!result.rows[0]) throw new Error(`Unable to create publication attempt for proposal ${input.proposalId}.`);
  return mapPublicationAttempt(result.rows[0]);
}

export async function updateMarketPublicationAttempt(input: {
  id: number;
  status: MarketPublicationAttemptStatus;
  transactionHash?: string | null;
  marketId?: string | null;
  failureReason?: string | null;
}): Promise<void> {
  const result = await database.query(
    `UPDATE market_publish_attempts
        SET status = $2,
            transaction_hash = COALESCE($3, transaction_hash),
            market_id = COALESCE($4, market_id),
            failure_reason = $5,
            updated_at = NOW()
      WHERE id = $1`,
    [input.id, input.status, input.transactionHash ?? null, input.marketId ?? null, input.failureReason ?? null],
  );
  if (result.rowCount === 0) throw new Error(`Publication attempt ${input.id} was not found while updating its state.`);
}


// ------------------------------------------------------------------ Regional creator proposals (bot review)

/** Regional creator proposals the bot has not pre-checked yet, oldest first. */
export async function listBotReviewProposals(limit = 50): Promise<StoredMarketProposal[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND origin = 'MANUAL' AND bot_checked_at IS NULL
      ORDER BY "submittedAt" ASC LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Pending bot-review proposals from one wallet, for the per-wallet limit. */
export async function countPendingBotReviewProposals(walletAddress: string): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND lower("walletAddress") = lower($1)`,
    [walletAddress],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** True when another live proposal (waiting or approved, not yet closed) already asks the same question. */
export async function hasOpenProposalWithQuestion(question: string, excludeId: string): Promise<boolean> {
  const result = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM market_proposals
        WHERE id <> $2
          AND lower(btrim(question)) = lower(btrim($1))
          AND status IN ('PENDING_APPROVAL', 'APPROVED')
          AND "closesAt" > NOW()
     ) AS exists`,
    [question, excludeId],
  );
  return Boolean(result.rows[0]?.exists);
}

/**
 * The bot's pre-check passed: the proposal stays PENDING_APPROVAL and now waits for the owner wallet. The bot never
 * approves. Only a proposal still waiting for its check changes, so an owner decision is never overwritten.
 */
export async function markBotCheckPassed(id: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** The bot's pre-check failed: rejected with the reason, which the creator sees. */
export async function rejectBotReviewProposal(id: string, note: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED', visibility = 'PRIVATE', review_note = $2, bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** At most this many headline markets at once; pinning another unpins the oldest. */
export const MAX_HEADLINE_MARKETS = 5;

/**
 * The owner pins or unpins a published, still-open market as a headline. Pinning a sixth unpins the oldest one, so the
 * top of the Markets page never holds more than MAX_HEADLINE_MARKETS. Returns the market's new state, or null.
 */
export async function setHeadlineMarket(proposalId: string, pinned: boolean): Promise<StoredMarketProposal | null> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals SET headline_at = ${pinned ? "NOW()" : "NULL"}
      WHERE id = $1 AND status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_market_id IS NOT NULL
        AND ($2::boolean = false OR "closesAt" > NOW())
      RETURNING *`,
    [proposalId, pinned],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (pinned) {
    await database.query(
      `UPDATE market_proposals SET headline_at = NULL
        WHERE headline_at IS NOT NULL AND id NOT IN (
          SELECT id FROM market_proposals WHERE headline_at IS NOT NULL ORDER BY headline_at DESC LIMIT ${MAX_HEADLINE_MARKETS}
        )`,
    );
  }
  return mapProposal(row, { includeReview: false });
}

/**
 * One-time move (owner's decision, 7 Dec 2026, testnet switch to Asset Oracle Test USDC). Open markets published on an
 * older markets contract that nobody has staked in are cleared of their old on-chain record, so the bot publishes
 * them again, with the same question and times, on the current contract. A market with any stake is never moved.
 * Only approved, public markets closing more than 2 hours from now are moved. Runs once per chain and manager.
 */
export async function moveUnstakedOpenMarkets(input: {
  chainId: number;
  managerAddress: string;
  hasStakes: (oldManager: string, marketId: string) => Promise<boolean>;
}): Promise<{ moved: number; kept: number }> {
  const manager = input.managerAddress.toLowerCase();
  const migrationKey = `move_unstaked_open_markets_${input.chainId}_${manager}`;
  const done = await database.query("SELECT 1 FROM market_store_migrations WHERE migration_key = $1", [migrationKey]);
  if (done.rows.length > 0) return { moved: 0, kept: 0 };
  const candidates = await database.query<{ id: string; onchain_manager_address: string; onchain_market_id: string }>(
    `SELECT id, onchain_manager_address, onchain_market_id::text FROM market_proposals
      WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = $1
        AND onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
        AND lower(onchain_manager_address) <> $2
        AND "closesAt" > NOW() + INTERVAL '2 hours'`,
    [input.chainId, manager],
  );
  const movable: string[] = [];
  let kept = 0;
  for (const row of candidates.rows) {
    // Any doubt (a failed read) keeps the market where it is.
    const staked = await input.hasStakes(row.onchain_manager_address, row.onchain_market_id).catch(() => true);
    if (staked) kept += 1; else movable.push(row.id);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (claimed.rows.length === 0) {
      await client.query("ROLLBACK");
      return { moved: 0, kept: 0 };
    }
    const moved = movable.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals
          SET onchain_market_id = NULL, onchain_tx_hash = NULL, onchain_manager_address = NULL, onchain_chain_id = NULL,
              visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED' AND lower(onchain_manager_address) <> $2`,
      [movable, manager],
    );
    await client.query("COMMIT");
    return { moved: Number(moved.rowCount ?? 0), kept };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair (7 Dec 2026): the first market move kept those markets PUBLIC, but the bot only publishes generated markets
 * that are still PRIVATE (publishing makes them public), so none were published. Approved generated markets that were
 * never published on any contract go back to PRIVATE so the bot publishes them. Safe to run every time.
 */
export async function privatizeUnpublishedAutomated(): Promise<number> {
  const result = await database.query(
    `UPDATE market_proposals SET visibility = 'PRIVATE'
      WHERE origin = 'AUTOMATED' AND status = 'APPROVED' AND visibility = 'PUBLIC'
        AND onchain_market_id IS NULL AND onchain_tx_hash IS NULL AND onchain_manager_address IS NULL`,
  );
  return Number(result.rowCount ?? 0);
}
),
      market_id TEXT NOT NULL CHECK (market_id ~ '^[1-9][0-9]*
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_publish_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      status TEXT NOT NULL CHECK (status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED', 'FAILED')),
      transaction_hash TEXT,
      market_id TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address, attempt_number)
    )
  `);
  await database.query(`ALTER TABLE market_publish_attempts DROP CONSTRAINT IF EXISTS market_publish_attempts_chain_id_check`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_publish_attempts_recovery_idx
    ON market_publish_attempts (chain_id, manager_address, status, proposal_id)
    WHERE status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED')
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_store_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function createMarketProposal(
  input: MarketProposalInput,
  walletAddress: string,
  client?: PoolClient,
  reviewPath: "OWNER" | "BOT" = "OWNER",
): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
  (id, question, description, category, sport, "closesAt", "resolvesAt",
   "resolutionRule", "walletAddress", status, review_path)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10)
 RETURNING *`,
    [
  randomUUID(),
  input.question,
  input.description,
  input.category,
  input.sport ?? null,
  input.closesAt,
  input.resolvesAt,
  JSON.stringify(input.resolutionRule),
  walletAddress.toLowerCase(),
  reviewPath,
],
  );

  return mapProposal(result.rows[0]);
}

/** API-ingested markets are private and await approval by one authorized market maker. */
export async function createAutomatedMarketProposal(input: MarketProposalInput, client?: PoolClient): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
      (id, question, description, category, sport, "closesAt", "resolvesAt",
       "resolutionRule", "walletAddress", status, origin, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'PENDING_APPROVAL', 'AUTOMATED', 'PRIVATE')
     RETURNING *`,
    [randomUUID(), input.question, input.description, input.category, input.sport ?? null,
      input.closesAt, input.resolvesAt, JSON.stringify(input.resolutionRule)],
  );
  return mapProposal(result.rows[0]);
}

/** Approval of an automated API market is owner-only (enforced by the owner-only guard); rejection is open to market makers. */
export async function decideAutomatedMarketProposal(
  id: string,
  decision: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'AUTOMATED'
        AND status = 'PENDING_APPROVAL'
        AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
      RETURNING *`,
    [id, decision],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listAutomatedMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'AUTOMATED' AND visibility = 'PRIVATE' AND ${currentContractCondition("", options)}
      ORDER BY "submittedAt" DESC`,
  );
  return result.rows.map((row) => mapProposal(row));
}

export async function updateOwnedMarketProposal(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND lower("walletAddress") = lower($2)
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * A reviewer sends a pending proposal back to its proposer with a reason. For a paid proposal the
 * fee stays in escrow. The proposer then has a limited time to resubmit (see resubmitProposalAfterChanges).
 */
export async function requestProposalChanges(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'CHANGES_REQUESTED',
            review_note = $2,
            changes_requested_at = NOW(),
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL'
        AND onchain_tx_hash IS NULL
        AND onchain_market_id IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * The proposer's edit after a change request. It succeeds only for the wallet that submitted the
 * proposal, only while it is waiting for changes, and only inside the allowed time window, so a
 * paid proposal can never be edited after approval or rejection, or after the window has closed.
 */
export async function resubmitProposalAfterChanges(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
  windowMs: number,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND origin = 'MANUAL'
       AND lower("walletAddress") = lower($2)
       AND status = 'CHANGES_REQUESTED'
       AND changes_requested_at > NOW() - ($10::double precision * INTERVAL '1 millisecond')
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
      windowMs,
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Attach a reviewer's reason to a rejected proposal (or one waiting for changes). */
export async function setProposalReviewNote(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET review_note = $2
      WHERE id = $1
        AND status IN ('REJECTED', 'CHANGES_REQUESTED')
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Change requests that were not answered within the window. Oldest first, a small batch at a time. */
export async function listExpiredChangeRequests(windowMs: number, limit = 20): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'MANUAL'
        AND status = 'CHANGES_REQUESTED'
        AND changes_requested_at <= NOW() - ($1::double precision * INTERVAL '1 millisecond')
      ORDER BY changes_requested_at ASC
      LIMIT $2`,
    [windowMs, Math.max(1, Math.min(100, Math.floor(limit)))],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Close an unanswered change request that has no escrowed fee (a market maker's own proposal). */
export async function closeExpiredChangeRequest(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED',
            review_note = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND status = 'CHANGES_REQUESTED'
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE origin = 'MANUAL' AND ${currentContractCondition("", options)} ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

/** Approved proposals of either origin, exposed only to the owner for evidence collection. */
export async function listApprovedMarketProposalsForEvidence(): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE status = 'APPROVED' AND ${currentContractCondition()}
      ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function getMarketProposal(
  id: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [id],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Safety ceiling for one read of the published markets. */
export const MAX_PUBLISHED_MARKETS = 5000;

/**
 * Published markets on the current contract that have closed in the last `days` days and have no recorded
 * finalization yet: the ones validators may still need to vote on. The validator page reads only these from
 * the chain instead of scanning every market. Newest closing time first, at most 200.
 */
export async function listMarketsAwaitingResult(options: { days?: number; manager?: string | null } = {}): Promise<Array<{ marketId: string; closesAt: string }>> {
  const days = Math.min(60, Math.max(1, Math.trunc(Number(options.days ?? 14)) || 14));
  // The caller names the contract it reads (the site sends its own), so the market numbers always belong to it.
  const manager = typeof options.manager === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.manager.trim()) ? options.manager.trim().toLowerCase() : null;
  const values: unknown[] = [days];
  if (manager) values.push(manager);
  const contractFilter = manager ? "lower(p.onchain_manager_address) = $2" : currentContractCondition("p");
  const result = await database.query<{ onchain_market_id: string; closesAt: Date | string }>(
    `SELECT p.onchain_market_id, p."closesAt"
     FROM market_proposals p
     WHERE p.status = 'APPROVED'
       AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p.onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND p.onchain_chain_id = ${NETWORK.chainId}
       AND p.visibility = 'PUBLIC'
       AND ${contractFilter}
       AND p."closesAt" <= NOW()
       AND p."closesAt" > NOW() - make_interval(days => $1)
       AND NOT EXISTS (
         SELECT 1 FROM market_lifecycle_transactions t
         WHERE t.chain_id = ${NETWORK.chainId}
           AND t.manager_address = lower(p.onchain_manager_address)
           AND t.market_id = p.onchain_market_id
           AND t.transaction_type = 'FINALIZATION'
       )
     ORDER BY p."closesAt" DESC
     LIMIT 200`,
    values,
  );
  return result.rows.map((row) => ({
    marketId: String(row.onchain_market_id),
    closesAt: new Date(row.closesAt).toISOString(),
  }));
}

export async function listPublishedMarkets(options: { limit?: number; category?: string } = {}): Promise<
  StoredMarketProposal[]
> {
  const filters = [
    "status = 'APPROVED'",
    "onchain_market_id ~ '^[1-9][0-9]*$'",
    "onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'",
    "onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'",
    `onchain_chain_id = ${NETWORK.chainId}`,
    "visibility = 'PUBLIC'",
    currentContractCondition("", { includeStale: true }),
  ];
  const values: unknown[] = [];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(category) = ${parameter} OR LOWER(category) = 'crypto' OR LOWER(category) = 'digital assets')`
      : `LOWER(category) = ${parameter}`);
  }

  // Always bounded. Callers ask for what they need: the developer API pages 100 at a time, the
  // website's list and the workers read every published market (up to a high safety ceiling).
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested)))
    : 100;
  values.push(limit);
  const limitClause = `LIMIT $${values.length}`;

  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE ${filters.join("\n       AND ")}
     ORDER BY "submittedAt" DESC
     ${limitClause}`,
    values,
  );

  // Public listings never carry a reviewer's private note.
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch one already-published market without loading the complete public catalogue. */
export async function getPublishedMarketByOnchainId(marketId: string): Promise<
  StoredMarketProposal | undefined
> {
  // Market numbers restart on each new contract, so only the current contract's market with this number is returned.
  const scope = managerScope(undefined, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE status = 'APPROVED'
       AND onchain_market_id = $1
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_chain_id = ${NETWORK.chainId}
       AND visibility = 'PUBLIC'${scope.sql}
     ORDER BY "submittedAt" DESC
     LIMIT 1`,
    [marketId, ...scope.values],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}

export async function recordOnchainPublication(input: {
  id: string;
  marketId: string;
  txHash: string;
  managerAddress: string;
  chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const existing = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (!existing.rows[0]) return undefined;
  const row = existing.rows[0] as MarketProposalRow & {
    onchain_tx_hash?: string | null;
    onchain_market_id?: string | null;
  };
  if (row.onchain_tx_hash) {
    if (row.onchain_tx_hash.toLowerCase() === input.txHash.toLowerCase() &&
        row.onchain_market_id === input.marketId) {
      return mapProposal(row);
    }
    throw new Error("Proposal already has a recorded on-chain publication.");
  }

  let result;
  try {
    result = await database.query<MarketProposalRow>(
      `UPDATE market_proposals
       SET onchain_market_id = $2,
           onchain_tx_hash = $3,
           onchain_manager_address = $4,
           onchain_chain_id = $5,
           visibility = CASE WHEN status = 'APPROVED' AND $5 = ${NETWORK.chainId} THEN 'PUBLIC' ELSE 'PRIVATE' END
       WHERE id = $1 AND status = 'APPROVED' AND onchain_tx_hash IS NULL
       RETURNING *`,
      [input.id, input.marketId, input.txHash.toLowerCase(), input.managerAddress.toLowerCase(), input.chainId],
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal.");
    }
    throw error;
  }
  if (result.rows[0]) return mapProposal(result.rows[0]);

  const latest = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (latest.rows[0]) {
    const latestRow = latest.rows[0] as MarketProposalRow & { onchain_tx_hash?: string | null; onchain_market_id?: string | null };
    if (latestRow.onchain_tx_hash?.toLowerCase() === input.txHash.toLowerCase() &&
        latestRow.onchain_market_id === input.marketId) return mapProposal(latestRow);
    if (latestRow.onchain_tx_hash) throw new Error("Proposal already has a recorded on-chain publication.");
  }
  return undefined;
}

export async function listMarketProposalsByWallet(
  walletAddress: string,
): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE "walletAddress" = $1
     ORDER BY "submittedAt" DESC`,
    [walletAddress.toLowerCase()],
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function updateMarketProposalStatus(
  id: string,
  status: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET status = $2,
         visibility = 'PRIVATE'
     WHERE id = $1
       AND status = 'PENDING_APPROVAL'
       AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
     RETURNING *`,
    [id, status],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}


export type MarketPublicationAttemptStatus =
  | "PREPARED"
  | "SUBMITTED"
  | "RECONCILIATION_REQUIRED"
  | "PUBLISHED"
  | "FAILED";

export type MarketPublicationAttempt = {
  id: number;
  proposalId: string;
  chainId: number;
  managerAddress: string;
  attemptNumber: number;
  status: MarketPublicationAttemptStatus;
  transactionHash: string | null;
  marketId: string | null;
  failureReason: string | null;
};

type MarketPublicationAttemptRow = {
  id: number;
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  attempt_number: number;
  status: MarketPublicationAttemptStatus;
  transaction_hash: string | null;
  market_id: string | null;
  failure_reason: string | null;
};

function mapPublicationAttempt(row: MarketPublicationAttemptRow): MarketPublicationAttempt {
  return {
    id: Number(row.id),
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    transactionHash: row.transaction_hash,
    marketId: row.market_id,
    failureReason: row.failure_reason,
  };
}

/** One-time compatibility migration: legacy approved proposals may have been broadcast before attempts were tracked. */
export async function seedLegacyMarketPublicationAttempts(input: {
  chainId: number;
  managerAddress: string;
}): Promise<number> {
  if (input.chainId !== 42421) throw new Error("Legacy publication reconciliation is restricted to Enugu testnet (42421).");
  const client = await database.connect();
  const migrationKey = `legacy_market_publication_attempts_${input.chainId}_${input.managerAddress.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const seeded = await client.query(
      `INSERT INTO market_publish_attempts
        (proposal_id, chain_id, manager_address, attempt_number, status, failure_reason)
       SELECT id, $1, lower($2), 1, 'RECONCILIATION_REQUIRED',
              'Legacy proposal: verify prior on-chain publication before retrying.'
         FROM market_proposals
        WHERE status = 'APPROVED'
          AND onchain_tx_hash IS NULL
          AND onchain_market_id IS NULL
       ON CONFLICT (proposal_id, chain_id, manager_address, attempt_number) DO NOTHING
       RETURNING id`,
      [input.chainId, input.managerAddress],
    );
    await client.query("COMMIT");
    return seeded.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired testnet V3 manager: the only contract that had markets broadcast before attempts were tracked. */
export const LEGACY_V3_MANAGER_ADDRESS = "0x1cdc838bff36b3af7b4af0243bc01f3c3ae319d3";
export const LEGACY_SEED_REASON = "Legacy proposal: verify prior on-chain publication before retrying.";
export const DROPPED_BACKLOG_REASON = "Set aside: marked by the retired V3 safety step for a newer contract; never sent on-chain.";

/**
 * One-time repair (owner's decision, 2 Dec 2026). When testnet moved to Markets V5, the V3-only legacy seeding also ran
 * for the V5 address and marked every approved-but-unpublished proposal "verify before retrying", so none could be
 * published. Nothing was ever sent to V5 for them. Generated (AUTOMATED) proposals in that backlog are set aside
 * (REJECTED, private) and never published; a person's proposal keeps its approval and is simply retried. Their seeded
 * attempts are closed as FAILED. Never touches the V3 address, and runs once per chain and manager.
 */
export async function dropWronglySeededBacklog(input: { chainId: number; managerAddress: string }): Promise<{ dropped: number; retried: number }> {
  const manager = input.managerAddress.toLowerCase();
  if (manager === LEGACY_V3_MANAGER_ADDRESS) return { dropped: 0, retried: 0 };
  const client = await database.connect();
  const migrationKey = `drop_wrongly_seeded_backlog_${input.chainId}_${manager}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return { dropped: 0, retried: 0 };
    }
    const closed = await client.query(
      `UPDATE market_publish_attempts SET status = 'FAILED', failure_reason = $4, updated_at = NOW()
        WHERE chain_id = $1 AND manager_address = $2 AND status = 'RECONCILIATION_REQUIRED'
          AND transaction_hash IS NULL AND failure_reason = $3
        RETURNING proposal_id`,
      [input.chainId, manager, LEGACY_SEED_REASON, DROPPED_BACKLOG_REASON],
    );
    const ids = closed.rows.map((row: { proposal_id: string }) => row.proposal_id);
    const dropped = ids.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals SET status = 'REJECTED', visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND origin = 'AUTOMATED' AND status = 'APPROVED'
          AND onchain_tx_hash IS NULL AND onchain_market_id IS NULL`,
      [ids],
    );
    await client.query("COMMIT");
    const droppedCount = Number(dropped.rowCount ?? 0);
    return { dropped: droppedCount, retried: ids.length - droppedCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getLatestMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt | undefined> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `SELECT id, proposal_id, chain_id, manager_address, attempt_number, status,
            transaction_hash, market_id, failure_reason
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
      ORDER BY attempt_number DESC LIMIT 1`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  return result.rows[0] ? mapPublicationAttempt(result.rows[0]) : undefined;
}

/** Create a durable PREPARED record before the wallet client can broadcast a transaction. */
export async function createMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `INSERT INTO market_publish_attempts
       (proposal_id, chain_id, manager_address, attempt_number, status)
     SELECT $1, $2, lower($3), COALESCE(MAX(attempt_number), 0) + 1, 'PREPARED'
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
     RETURNING id, proposal_id, chain_id, manager_address, attempt_number, status,
               transaction_hash, market_id, failure_reason`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  if (!result.rows[0]) throw new Error(`Unable to create publication attempt for proposal ${input.proposalId}.`);
  return mapPublicationAttempt(result.rows[0]);
}

export async function updateMarketPublicationAttempt(input: {
  id: number;
  status: MarketPublicationAttemptStatus;
  transactionHash?: string | null;
  marketId?: string | null;
  failureReason?: string | null;
}): Promise<void> {
  const result = await database.query(
    `UPDATE market_publish_attempts
        SET status = $2,
            transaction_hash = COALESCE($3, transaction_hash),
            market_id = COALESCE($4, market_id),
            failure_reason = $5,
            updated_at = NOW()
      WHERE id = $1`,
    [input.id, input.status, input.transactionHash ?? null, input.marketId ?? null, input.failureReason ?? null],
  );
  if (result.rowCount === 0) throw new Error(`Publication attempt ${input.id} was not found while updating its state.`);
}


// ------------------------------------------------------------------ Regional creator proposals (bot review)

/** Regional creator proposals the bot has not pre-checked yet, oldest first. */
export async function listBotReviewProposals(limit = 50): Promise<StoredMarketProposal[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND origin = 'MANUAL' AND bot_checked_at IS NULL
      ORDER BY "submittedAt" ASC LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Pending bot-review proposals from one wallet, for the per-wallet limit. */
export async function countPendingBotReviewProposals(walletAddress: string): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND lower("walletAddress") = lower($1)`,
    [walletAddress],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** True when another live proposal (waiting or approved, not yet closed) already asks the same question. */
export async function hasOpenProposalWithQuestion(question: string, excludeId: string): Promise<boolean> {
  const result = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM market_proposals
        WHERE id <> $2
          AND lower(btrim(question)) = lower(btrim($1))
          AND status IN ('PENDING_APPROVAL', 'APPROVED')
          AND "closesAt" > NOW()
     ) AS exists`,
    [question, excludeId],
  );
  return Boolean(result.rows[0]?.exists);
}

/**
 * The bot's pre-check passed: the proposal stays PENDING_APPROVAL and now waits for the owner wallet. The bot never
 * approves. Only a proposal still waiting for its check changes, so an owner decision is never overwritten.
 */
export async function markBotCheckPassed(id: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** The bot's pre-check failed: rejected with the reason, which the creator sees. */
export async function rejectBotReviewProposal(id: string, note: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED', visibility = 'PRIVATE', review_note = $2, bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** At most this many headline markets at once; pinning another unpins the oldest. */
export const MAX_HEADLINE_MARKETS = 5;

/**
 * The owner pins or unpins a published, still-open market as a headline. Pinning a sixth unpins the oldest one, so the
 * top of the Markets page never holds more than MAX_HEADLINE_MARKETS. Returns the market's new state, or null.
 */
export async function setHeadlineMarket(proposalId: string, pinned: boolean): Promise<StoredMarketProposal | null> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals SET headline_at = ${pinned ? "NOW()" : "NULL"}
      WHERE id = $1 AND status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_market_id IS NOT NULL
        AND ($2::boolean = false OR "closesAt" > NOW())
      RETURNING *`,
    [proposalId, pinned],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (pinned) {
    await database.query(
      `UPDATE market_proposals SET headline_at = NULL
        WHERE headline_at IS NOT NULL AND id NOT IN (
          SELECT id FROM market_proposals WHERE headline_at IS NOT NULL ORDER BY headline_at DESC LIMIT ${MAX_HEADLINE_MARKETS}
        )`,
    );
  }
  return mapProposal(row, { includeReview: false });
}

/**
 * One-time move (owner's decision, 7 Dec 2026, testnet switch to Asset Oracle Test USDC). Open markets published on an
 * older markets contract that nobody has staked in are cleared of their old on-chain record, so the bot publishes
 * them again, with the same question and times, on the current contract. A market with any stake is never moved.
 * Only approved, public markets closing more than 2 hours from now are moved. Runs once per chain and manager.
 */
export async function moveUnstakedOpenMarkets(input: {
  chainId: number;
  managerAddress: string;
  hasStakes: (oldManager: string, marketId: string) => Promise<boolean>;
}): Promise<{ moved: number; kept: number }> {
  const manager = input.managerAddress.toLowerCase();
  const migrationKey = `move_unstaked_open_markets_${input.chainId}_${manager}`;
  const done = await database.query("SELECT 1 FROM market_store_migrations WHERE migration_key = $1", [migrationKey]);
  if (done.rows.length > 0) return { moved: 0, kept: 0 };
  const candidates = await database.query<{ id: string; onchain_manager_address: string; onchain_market_id: string }>(
    `SELECT id, onchain_manager_address, onchain_market_id::text FROM market_proposals
      WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = $1
        AND onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
        AND lower(onchain_manager_address) <> $2
        AND "closesAt" > NOW() + INTERVAL '2 hours'`,
    [input.chainId, manager],
  );
  const movable: string[] = [];
  let kept = 0;
  for (const row of candidates.rows) {
    // Any doubt (a failed read) keeps the market where it is.
    const staked = await input.hasStakes(row.onchain_manager_address, row.onchain_market_id).catch(() => true);
    if (staked) kept += 1; else movable.push(row.id);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (claimed.rows.length === 0) {
      await client.query("ROLLBACK");
      return { moved: 0, kept: 0 };
    }
    const moved = movable.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals
          SET onchain_market_id = NULL, onchain_tx_hash = NULL, onchain_manager_address = NULL, onchain_chain_id = NULL,
              visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED' AND lower(onchain_manager_address) <> $2`,
      [movable, manager],
    );
    await client.query("COMMIT");
    return { moved: Number(moved.rowCount ?? 0), kept };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair (7 Dec 2026): the first market move kept those markets PUBLIC, but the bot only publishes generated markets
 * that are still PRIVATE (publishing makes them public), so none were published. Approved generated markets that were
 * never published on any contract go back to PRIVATE so the bot publishes them. Safe to run every time.
 */
export async function privatizeUnpublishedAutomated(): Promise<number> {
  const result = await database.query(
    `UPDATE market_proposals SET visibility = 'PRIVATE'
      WHERE origin = 'AUTOMATED' AND status = 'APPROVED' AND visibility = 'PUBLIC'
        AND onchain_market_id IS NULL AND onchain_tx_hash IS NULL AND onchain_manager_address IS NULL`,
  );
  return Number(result.rowCount ?? 0);
}
),
      transaction_hash TEXT NOT NULL CHECK (transaction_hash ~ '^0x[0-9a-fA-F]{64}
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_publish_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      status TEXT NOT NULL CHECK (status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED', 'FAILED')),
      transaction_hash TEXT,
      market_id TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address, attempt_number)
    )
  `);
  await database.query(`ALTER TABLE market_publish_attempts DROP CONSTRAINT IF EXISTS market_publish_attempts_chain_id_check`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_publish_attempts_recovery_idx
    ON market_publish_attempts (chain_id, manager_address, status, proposal_id)
    WHERE status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED')
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_store_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function createMarketProposal(
  input: MarketProposalInput,
  walletAddress: string,
  client?: PoolClient,
  reviewPath: "OWNER" | "BOT" = "OWNER",
): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
  (id, question, description, category, sport, "closesAt", "resolvesAt",
   "resolutionRule", "walletAddress", status, review_path)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10)
 RETURNING *`,
    [
  randomUUID(),
  input.question,
  input.description,
  input.category,
  input.sport ?? null,
  input.closesAt,
  input.resolvesAt,
  JSON.stringify(input.resolutionRule),
  walletAddress.toLowerCase(),
  reviewPath,
],
  );

  return mapProposal(result.rows[0]);
}

/** API-ingested markets are private and await approval by one authorized market maker. */
export async function createAutomatedMarketProposal(input: MarketProposalInput, client?: PoolClient): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
      (id, question, description, category, sport, "closesAt", "resolvesAt",
       "resolutionRule", "walletAddress", status, origin, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'PENDING_APPROVAL', 'AUTOMATED', 'PRIVATE')
     RETURNING *`,
    [randomUUID(), input.question, input.description, input.category, input.sport ?? null,
      input.closesAt, input.resolvesAt, JSON.stringify(input.resolutionRule)],
  );
  return mapProposal(result.rows[0]);
}

/** Approval of an automated API market is owner-only (enforced by the owner-only guard); rejection is open to market makers. */
export async function decideAutomatedMarketProposal(
  id: string,
  decision: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'AUTOMATED'
        AND status = 'PENDING_APPROVAL'
        AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
      RETURNING *`,
    [id, decision],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listAutomatedMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'AUTOMATED' AND visibility = 'PRIVATE' AND ${currentContractCondition("", options)}
      ORDER BY "submittedAt" DESC`,
  );
  return result.rows.map((row) => mapProposal(row));
}

export async function updateOwnedMarketProposal(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND lower("walletAddress") = lower($2)
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * A reviewer sends a pending proposal back to its proposer with a reason. For a paid proposal the
 * fee stays in escrow. The proposer then has a limited time to resubmit (see resubmitProposalAfterChanges).
 */
export async function requestProposalChanges(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'CHANGES_REQUESTED',
            review_note = $2,
            changes_requested_at = NOW(),
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL'
        AND onchain_tx_hash IS NULL
        AND onchain_market_id IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * The proposer's edit after a change request. It succeeds only for the wallet that submitted the
 * proposal, only while it is waiting for changes, and only inside the allowed time window, so a
 * paid proposal can never be edited after approval or rejection, or after the window has closed.
 */
export async function resubmitProposalAfterChanges(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
  windowMs: number,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND origin = 'MANUAL'
       AND lower("walletAddress") = lower($2)
       AND status = 'CHANGES_REQUESTED'
       AND changes_requested_at > NOW() - ($10::double precision * INTERVAL '1 millisecond')
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
      windowMs,
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Attach a reviewer's reason to a rejected proposal (or one waiting for changes). */
export async function setProposalReviewNote(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET review_note = $2
      WHERE id = $1
        AND status IN ('REJECTED', 'CHANGES_REQUESTED')
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Change requests that were not answered within the window. Oldest first, a small batch at a time. */
export async function listExpiredChangeRequests(windowMs: number, limit = 20): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'MANUAL'
        AND status = 'CHANGES_REQUESTED'
        AND changes_requested_at <= NOW() - ($1::double precision * INTERVAL '1 millisecond')
      ORDER BY changes_requested_at ASC
      LIMIT $2`,
    [windowMs, Math.max(1, Math.min(100, Math.floor(limit)))],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Close an unanswered change request that has no escrowed fee (a market maker's own proposal). */
export async function closeExpiredChangeRequest(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED',
            review_note = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND status = 'CHANGES_REQUESTED'
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE origin = 'MANUAL' AND ${currentContractCondition("", options)} ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

/** Approved proposals of either origin, exposed only to the owner for evidence collection. */
export async function listApprovedMarketProposalsForEvidence(): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE status = 'APPROVED' AND ${currentContractCondition()}
      ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function getMarketProposal(
  id: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [id],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Safety ceiling for one read of the published markets. */
export const MAX_PUBLISHED_MARKETS = 5000;

/**
 * Published markets on the current contract that have closed in the last `days` days and have no recorded
 * finalization yet: the ones validators may still need to vote on. The validator page reads only these from
 * the chain instead of scanning every market. Newest closing time first, at most 200.
 */
export async function listMarketsAwaitingResult(options: { days?: number; manager?: string | null } = {}): Promise<Array<{ marketId: string; closesAt: string }>> {
  const days = Math.min(60, Math.max(1, Math.trunc(Number(options.days ?? 14)) || 14));
  // The caller names the contract it reads (the site sends its own), so the market numbers always belong to it.
  const manager = typeof options.manager === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.manager.trim()) ? options.manager.trim().toLowerCase() : null;
  const values: unknown[] = [days];
  if (manager) values.push(manager);
  const contractFilter = manager ? "lower(p.onchain_manager_address) = $2" : currentContractCondition("p");
  const result = await database.query<{ onchain_market_id: string; closesAt: Date | string }>(
    `SELECT p.onchain_market_id, p."closesAt"
     FROM market_proposals p
     WHERE p.status = 'APPROVED'
       AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p.onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND p.onchain_chain_id = ${NETWORK.chainId}
       AND p.visibility = 'PUBLIC'
       AND ${contractFilter}
       AND p."closesAt" <= NOW()
       AND p."closesAt" > NOW() - make_interval(days => $1)
       AND NOT EXISTS (
         SELECT 1 FROM market_lifecycle_transactions t
         WHERE t.chain_id = ${NETWORK.chainId}
           AND t.manager_address = lower(p.onchain_manager_address)
           AND t.market_id = p.onchain_market_id
           AND t.transaction_type = 'FINALIZATION'
       )
     ORDER BY p."closesAt" DESC
     LIMIT 200`,
    values,
  );
  return result.rows.map((row) => ({
    marketId: String(row.onchain_market_id),
    closesAt: new Date(row.closesAt).toISOString(),
  }));
}

export async function listPublishedMarkets(options: { limit?: number; category?: string } = {}): Promise<
  StoredMarketProposal[]
> {
  const filters = [
    "status = 'APPROVED'",
    "onchain_market_id ~ '^[1-9][0-9]*$'",
    "onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'",
    "onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'",
    `onchain_chain_id = ${NETWORK.chainId}`,
    "visibility = 'PUBLIC'",
    currentContractCondition("", { includeStale: true }),
  ];
  const values: unknown[] = [];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(category) = ${parameter} OR LOWER(category) = 'crypto' OR LOWER(category) = 'digital assets')`
      : `LOWER(category) = ${parameter}`);
  }

  // Always bounded. Callers ask for what they need: the developer API pages 100 at a time, the
  // website's list and the workers read every published market (up to a high safety ceiling).
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested)))
    : 100;
  values.push(limit);
  const limitClause = `LIMIT $${values.length}`;

  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE ${filters.join("\n       AND ")}
     ORDER BY "submittedAt" DESC
     ${limitClause}`,
    values,
  );

  // Public listings never carry a reviewer's private note.
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch one already-published market without loading the complete public catalogue. */
export async function getPublishedMarketByOnchainId(marketId: string): Promise<
  StoredMarketProposal | undefined
> {
  // Market numbers restart on each new contract, so only the current contract's market with this number is returned.
  const scope = managerScope(undefined, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE status = 'APPROVED'
       AND onchain_market_id = $1
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_chain_id = ${NETWORK.chainId}
       AND visibility = 'PUBLIC'${scope.sql}
     ORDER BY "submittedAt" DESC
     LIMIT 1`,
    [marketId, ...scope.values],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}

export async function recordOnchainPublication(input: {
  id: string;
  marketId: string;
  txHash: string;
  managerAddress: string;
  chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const existing = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (!existing.rows[0]) return undefined;
  const row = existing.rows[0] as MarketProposalRow & {
    onchain_tx_hash?: string | null;
    onchain_market_id?: string | null;
  };
  if (row.onchain_tx_hash) {
    if (row.onchain_tx_hash.toLowerCase() === input.txHash.toLowerCase() &&
        row.onchain_market_id === input.marketId) {
      return mapProposal(row);
    }
    throw new Error("Proposal already has a recorded on-chain publication.");
  }

  let result;
  try {
    result = await database.query<MarketProposalRow>(
      `UPDATE market_proposals
       SET onchain_market_id = $2,
           onchain_tx_hash = $3,
           onchain_manager_address = $4,
           onchain_chain_id = $5,
           visibility = CASE WHEN status = 'APPROVED' AND $5 = ${NETWORK.chainId} THEN 'PUBLIC' ELSE 'PRIVATE' END
       WHERE id = $1 AND status = 'APPROVED' AND onchain_tx_hash IS NULL
       RETURNING *`,
      [input.id, input.marketId, input.txHash.toLowerCase(), input.managerAddress.toLowerCase(), input.chainId],
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal.");
    }
    throw error;
  }
  if (result.rows[0]) return mapProposal(result.rows[0]);

  const latest = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (latest.rows[0]) {
    const latestRow = latest.rows[0] as MarketProposalRow & { onchain_tx_hash?: string | null; onchain_market_id?: string | null };
    if (latestRow.onchain_tx_hash?.toLowerCase() === input.txHash.toLowerCase() &&
        latestRow.onchain_market_id === input.marketId) return mapProposal(latestRow);
    if (latestRow.onchain_tx_hash) throw new Error("Proposal already has a recorded on-chain publication.");
  }
  return undefined;
}

export async function listMarketProposalsByWallet(
  walletAddress: string,
): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE "walletAddress" = $1
     ORDER BY "submittedAt" DESC`,
    [walletAddress.toLowerCase()],
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function updateMarketProposalStatus(
  id: string,
  status: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET status = $2,
         visibility = 'PRIVATE'
     WHERE id = $1
       AND status = 'PENDING_APPROVAL'
       AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
     RETURNING *`,
    [id, status],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}


export type MarketPublicationAttemptStatus =
  | "PREPARED"
  | "SUBMITTED"
  | "RECONCILIATION_REQUIRED"
  | "PUBLISHED"
  | "FAILED";

export type MarketPublicationAttempt = {
  id: number;
  proposalId: string;
  chainId: number;
  managerAddress: string;
  attemptNumber: number;
  status: MarketPublicationAttemptStatus;
  transactionHash: string | null;
  marketId: string | null;
  failureReason: string | null;
};

type MarketPublicationAttemptRow = {
  id: number;
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  attempt_number: number;
  status: MarketPublicationAttemptStatus;
  transaction_hash: string | null;
  market_id: string | null;
  failure_reason: string | null;
};

function mapPublicationAttempt(row: MarketPublicationAttemptRow): MarketPublicationAttempt {
  return {
    id: Number(row.id),
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    transactionHash: row.transaction_hash,
    marketId: row.market_id,
    failureReason: row.failure_reason,
  };
}

/** One-time compatibility migration: legacy approved proposals may have been broadcast before attempts were tracked. */
export async function seedLegacyMarketPublicationAttempts(input: {
  chainId: number;
  managerAddress: string;
}): Promise<number> {
  if (input.chainId !== 42421) throw new Error("Legacy publication reconciliation is restricted to Enugu testnet (42421).");
  const client = await database.connect();
  const migrationKey = `legacy_market_publication_attempts_${input.chainId}_${input.managerAddress.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const seeded = await client.query(
      `INSERT INTO market_publish_attempts
        (proposal_id, chain_id, manager_address, attempt_number, status, failure_reason)
       SELECT id, $1, lower($2), 1, 'RECONCILIATION_REQUIRED',
              'Legacy proposal: verify prior on-chain publication before retrying.'
         FROM market_proposals
        WHERE status = 'APPROVED'
          AND onchain_tx_hash IS NULL
          AND onchain_market_id IS NULL
       ON CONFLICT (proposal_id, chain_id, manager_address, attempt_number) DO NOTHING
       RETURNING id`,
      [input.chainId, input.managerAddress],
    );
    await client.query("COMMIT");
    return seeded.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired testnet V3 manager: the only contract that had markets broadcast before attempts were tracked. */
export const LEGACY_V3_MANAGER_ADDRESS = "0x1cdc838bff36b3af7b4af0243bc01f3c3ae319d3";
export const LEGACY_SEED_REASON = "Legacy proposal: verify prior on-chain publication before retrying.";
export const DROPPED_BACKLOG_REASON = "Set aside: marked by the retired V3 safety step for a newer contract; never sent on-chain.";

/**
 * One-time repair (owner's decision, 2 Dec 2026). When testnet moved to Markets V5, the V3-only legacy seeding also ran
 * for the V5 address and marked every approved-but-unpublished proposal "verify before retrying", so none could be
 * published. Nothing was ever sent to V5 for them. Generated (AUTOMATED) proposals in that backlog are set aside
 * (REJECTED, private) and never published; a person's proposal keeps its approval and is simply retried. Their seeded
 * attempts are closed as FAILED. Never touches the V3 address, and runs once per chain and manager.
 */
export async function dropWronglySeededBacklog(input: { chainId: number; managerAddress: string }): Promise<{ dropped: number; retried: number }> {
  const manager = input.managerAddress.toLowerCase();
  if (manager === LEGACY_V3_MANAGER_ADDRESS) return { dropped: 0, retried: 0 };
  const client = await database.connect();
  const migrationKey = `drop_wrongly_seeded_backlog_${input.chainId}_${manager}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return { dropped: 0, retried: 0 };
    }
    const closed = await client.query(
      `UPDATE market_publish_attempts SET status = 'FAILED', failure_reason = $4, updated_at = NOW()
        WHERE chain_id = $1 AND manager_address = $2 AND status = 'RECONCILIATION_REQUIRED'
          AND transaction_hash IS NULL AND failure_reason = $3
        RETURNING proposal_id`,
      [input.chainId, manager, LEGACY_SEED_REASON, DROPPED_BACKLOG_REASON],
    );
    const ids = closed.rows.map((row: { proposal_id: string }) => row.proposal_id);
    const dropped = ids.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals SET status = 'REJECTED', visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND origin = 'AUTOMATED' AND status = 'APPROVED'
          AND onchain_tx_hash IS NULL AND onchain_market_id IS NULL`,
      [ids],
    );
    await client.query("COMMIT");
    const droppedCount = Number(dropped.rowCount ?? 0);
    return { dropped: droppedCount, retried: ids.length - droppedCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getLatestMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt | undefined> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `SELECT id, proposal_id, chain_id, manager_address, attempt_number, status,
            transaction_hash, market_id, failure_reason
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
      ORDER BY attempt_number DESC LIMIT 1`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  return result.rows[0] ? mapPublicationAttempt(result.rows[0]) : undefined;
}

/** Create a durable PREPARED record before the wallet client can broadcast a transaction. */
export async function createMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `INSERT INTO market_publish_attempts
       (proposal_id, chain_id, manager_address, attempt_number, status)
     SELECT $1, $2, lower($3), COALESCE(MAX(attempt_number), 0) + 1, 'PREPARED'
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
     RETURNING id, proposal_id, chain_id, manager_address, attempt_number, status,
               transaction_hash, market_id, failure_reason`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  if (!result.rows[0]) throw new Error(`Unable to create publication attempt for proposal ${input.proposalId}.`);
  return mapPublicationAttempt(result.rows[0]);
}

export async function updateMarketPublicationAttempt(input: {
  id: number;
  status: MarketPublicationAttemptStatus;
  transactionHash?: string | null;
  marketId?: string | null;
  failureReason?: string | null;
}): Promise<void> {
  const result = await database.query(
    `UPDATE market_publish_attempts
        SET status = $2,
            transaction_hash = COALESCE($3, transaction_hash),
            market_id = COALESCE($4, market_id),
            failure_reason = $5,
            updated_at = NOW()
      WHERE id = $1`,
    [input.id, input.status, input.transactionHash ?? null, input.marketId ?? null, input.failureReason ?? null],
  );
  if (result.rowCount === 0) throw new Error(`Publication attempt ${input.id} was not found while updating its state.`);
}


// ------------------------------------------------------------------ Regional creator proposals (bot review)

/** Regional creator proposals the bot has not pre-checked yet, oldest first. */
export async function listBotReviewProposals(limit = 50): Promise<StoredMarketProposal[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND origin = 'MANUAL' AND bot_checked_at IS NULL
      ORDER BY "submittedAt" ASC LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Pending bot-review proposals from one wallet, for the per-wallet limit. */
export async function countPendingBotReviewProposals(walletAddress: string): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND lower("walletAddress") = lower($1)`,
    [walletAddress],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** True when another live proposal (waiting or approved, not yet closed) already asks the same question. */
export async function hasOpenProposalWithQuestion(question: string, excludeId: string): Promise<boolean> {
  const result = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM market_proposals
        WHERE id <> $2
          AND lower(btrim(question)) = lower(btrim($1))
          AND status IN ('PENDING_APPROVAL', 'APPROVED')
          AND "closesAt" > NOW()
     ) AS exists`,
    [question, excludeId],
  );
  return Boolean(result.rows[0]?.exists);
}

/**
 * The bot's pre-check passed: the proposal stays PENDING_APPROVAL and now waits for the owner wallet. The bot never
 * approves. Only a proposal still waiting for its check changes, so an owner decision is never overwritten.
 */
export async function markBotCheckPassed(id: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** The bot's pre-check failed: rejected with the reason, which the creator sees. */
export async function rejectBotReviewProposal(id: string, note: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED', visibility = 'PRIVATE', review_note = $2, bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** At most this many headline markets at once; pinning another unpins the oldest. */
export const MAX_HEADLINE_MARKETS = 5;

/**
 * The owner pins or unpins a published, still-open market as a headline. Pinning a sixth unpins the oldest one, so the
 * top of the Markets page never holds more than MAX_HEADLINE_MARKETS. Returns the market's new state, or null.
 */
export async function setHeadlineMarket(proposalId: string, pinned: boolean): Promise<StoredMarketProposal | null> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals SET headline_at = ${pinned ? "NOW()" : "NULL"}
      WHERE id = $1 AND status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_market_id IS NOT NULL
        AND ($2::boolean = false OR "closesAt" > NOW())
      RETURNING *`,
    [proposalId, pinned],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (pinned) {
    await database.query(
      `UPDATE market_proposals SET headline_at = NULL
        WHERE headline_at IS NOT NULL AND id NOT IN (
          SELECT id FROM market_proposals WHERE headline_at IS NOT NULL ORDER BY headline_at DESC LIMIT ${MAX_HEADLINE_MARKETS}
        )`,
    );
  }
  return mapProposal(row, { includeReview: false });
}

/**
 * One-time move (owner's decision, 7 Dec 2026, testnet switch to Asset Oracle Test USDC). Open markets published on an
 * older markets contract that nobody has staked in are cleared of their old on-chain record, so the bot publishes
 * them again, with the same question and times, on the current contract. A market with any stake is never moved.
 * Only approved, public markets closing more than 2 hours from now are moved. Runs once per chain and manager.
 */
export async function moveUnstakedOpenMarkets(input: {
  chainId: number;
  managerAddress: string;
  hasStakes: (oldManager: string, marketId: string) => Promise<boolean>;
}): Promise<{ moved: number; kept: number }> {
  const manager = input.managerAddress.toLowerCase();
  const migrationKey = `move_unstaked_open_markets_${input.chainId}_${manager}`;
  const done = await database.query("SELECT 1 FROM market_store_migrations WHERE migration_key = $1", [migrationKey]);
  if (done.rows.length > 0) return { moved: 0, kept: 0 };
  const candidates = await database.query<{ id: string; onchain_manager_address: string; onchain_market_id: string }>(
    `SELECT id, onchain_manager_address, onchain_market_id::text FROM market_proposals
      WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = $1
        AND onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
        AND lower(onchain_manager_address) <> $2
        AND "closesAt" > NOW() + INTERVAL '2 hours'`,
    [input.chainId, manager],
  );
  const movable: string[] = [];
  let kept = 0;
  for (const row of candidates.rows) {
    // Any doubt (a failed read) keeps the market where it is.
    const staked = await input.hasStakes(row.onchain_manager_address, row.onchain_market_id).catch(() => true);
    if (staked) kept += 1; else movable.push(row.id);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (claimed.rows.length === 0) {
      await client.query("ROLLBACK");
      return { moved: 0, kept: 0 };
    }
    const moved = movable.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals
          SET onchain_market_id = NULL, onchain_tx_hash = NULL, onchain_manager_address = NULL, onchain_chain_id = NULL,
              visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED' AND lower(onchain_manager_address) <> $2`,
      [movable, manager],
    );
    await client.query("COMMIT");
    return { moved: Number(moved.rowCount ?? 0), kept };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair (7 Dec 2026): the first market move kept those markets PUBLIC, but the bot only publishes generated markets
 * that are still PRIVATE (publishing makes them public), so none were published. Approved generated markets that were
 * never published on any contract go back to PRIVATE so the bot publishes them. Safe to run every time.
 */
export async function privatizeUnpublishedAutomated(): Promise<number> {
  const result = await database.query(
    `UPDATE market_proposals SET visibility = 'PRIVATE'
      WHERE origin = 'AUTOMATED' AND status = 'APPROVED' AND visibility = 'PUBLIC'
        AND onchain_market_id IS NULL AND onchain_tx_hash IS NULL AND onchain_manager_address IS NULL`,
  );
  return Number(result.rowCount ?? 0);
}
),
      visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'PUBLIC')),
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address),
      UNIQUE (chain_id, manager_address, market_id),
      UNIQUE (chain_id, transaction_hash)
    )
  `);
  // Preserve existing verified publications when upgrading the single-chain schema.
  await database.query(`
    INSERT INTO market_chain_publications
      (proposal_id, chain_id, manager_address, market_id, transaction_hash, visibility)
    SELECT id, onchain_chain_id, lower(onchain_manager_address), onchain_market_id,
           lower(onchain_tx_hash), 'PUBLIC'
      FROM market_proposals
     WHERE onchain_chain_id IS NOT NULL
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_publish_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      status TEXT NOT NULL CHECK (status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED', 'FAILED')),
      transaction_hash TEXT,
      market_id TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address, attempt_number)
    )
  `);
  await database.query(`ALTER TABLE market_publish_attempts DROP CONSTRAINT IF EXISTS market_publish_attempts_chain_id_check`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_publish_attempts_recovery_idx
    ON market_publish_attempts (chain_id, manager_address, status, proposal_id)
    WHERE status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED')
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_store_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function createMarketProposal(
  input: MarketProposalInput,
  walletAddress: string,
  client?: PoolClient,
  reviewPath: "OWNER" | "BOT" = "OWNER",
): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
  (id, question, description, category, sport, "closesAt", "resolvesAt",
   "resolutionRule", "walletAddress", status, review_path)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10)
 RETURNING *`,
    [
  randomUUID(),
  input.question,
  input.description,
  input.category,
  input.sport ?? null,
  input.closesAt,
  input.resolvesAt,
  JSON.stringify(input.resolutionRule),
  walletAddress.toLowerCase(),
  reviewPath,
],
  );

  return mapProposal(result.rows[0]);
}

/** API-ingested markets are private and await approval by one authorized market maker. */
export async function createAutomatedMarketProposal(input: MarketProposalInput, client?: PoolClient): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
      (id, question, description, category, sport, "closesAt", "resolvesAt",
       "resolutionRule", "walletAddress", status, origin, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'PENDING_APPROVAL', 'AUTOMATED', 'PRIVATE')
     RETURNING *`,
    [randomUUID(), input.question, input.description, input.category, input.sport ?? null,
      input.closesAt, input.resolvesAt, JSON.stringify(input.resolutionRule)],
  );
  return mapProposal(result.rows[0]);
}

/** Approval of an automated API market is owner-only (enforced by the owner-only guard); rejection is open to market makers. */
export async function decideAutomatedMarketProposal(
  id: string,
  decision: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'AUTOMATED'
        AND status = 'PENDING_APPROVAL'
        AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
      RETURNING *`,
    [id, decision],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listAutomatedMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'AUTOMATED' AND visibility = 'PRIVATE' AND ${currentContractCondition("", options)}
      ORDER BY "submittedAt" DESC`,
  );
  return result.rows.map((row) => mapProposal(row));
}

export async function updateOwnedMarketProposal(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND lower("walletAddress") = lower($2)
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * A reviewer sends a pending proposal back to its proposer with a reason. For a paid proposal the
 * fee stays in escrow. The proposer then has a limited time to resubmit (see resubmitProposalAfterChanges).
 */
export async function requestProposalChanges(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'CHANGES_REQUESTED',
            review_note = $2,
            changes_requested_at = NOW(),
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL'
        AND onchain_tx_hash IS NULL
        AND onchain_market_id IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * The proposer's edit after a change request. It succeeds only for the wallet that submitted the
 * proposal, only while it is waiting for changes, and only inside the allowed time window, so a
 * paid proposal can never be edited after approval or rejection, or after the window has closed.
 */
export async function resubmitProposalAfterChanges(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
  windowMs: number,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND origin = 'MANUAL'
       AND lower("walletAddress") = lower($2)
       AND status = 'CHANGES_REQUESTED'
       AND changes_requested_at > NOW() - ($10::double precision * INTERVAL '1 millisecond')
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
      windowMs,
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Attach a reviewer's reason to a rejected proposal (or one waiting for changes). */
export async function setProposalReviewNote(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET review_note = $2
      WHERE id = $1
        AND status IN ('REJECTED', 'CHANGES_REQUESTED')
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Change requests that were not answered within the window. Oldest first, a small batch at a time. */
export async function listExpiredChangeRequests(windowMs: number, limit = 20): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'MANUAL'
        AND status = 'CHANGES_REQUESTED'
        AND changes_requested_at <= NOW() - ($1::double precision * INTERVAL '1 millisecond')
      ORDER BY changes_requested_at ASC
      LIMIT $2`,
    [windowMs, Math.max(1, Math.min(100, Math.floor(limit)))],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Close an unanswered change request that has no escrowed fee (a market maker's own proposal). */
export async function closeExpiredChangeRequest(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED',
            review_note = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND status = 'CHANGES_REQUESTED'
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE origin = 'MANUAL' AND ${currentContractCondition("", options)} ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

/** Approved proposals of either origin, exposed only to the owner for evidence collection. */
export async function listApprovedMarketProposalsForEvidence(): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE status = 'APPROVED' AND ${currentContractCondition()}
      ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function getMarketProposal(
  id: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [id],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Safety ceiling for one read of the published markets. */
export const MAX_PUBLISHED_MARKETS = 5000;

/**
 * Published markets on the current contract that have closed in the last `days` days and have no recorded
 * finalization yet: the ones validators may still need to vote on. The validator page reads only these from
 * the chain instead of scanning every market. Newest closing time first, at most 200.
 */
export async function listMarketsAwaitingResult(options: { days?: number; manager?: string | null } = {}): Promise<Array<{ marketId: string; closesAt: string }>> {
  const days = Math.min(60, Math.max(1, Math.trunc(Number(options.days ?? 14)) || 14));
  // The caller names the contract it reads (the site sends its own), so the market numbers always belong to it.
  const manager = typeof options.manager === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.manager.trim()) ? options.manager.trim().toLowerCase() : null;
  const values: unknown[] = [days];
  if (manager) values.push(manager);
  const contractFilter = manager ? "lower(p.onchain_manager_address) = $2" : currentContractCondition("p");
  const result = await database.query<{ onchain_market_id: string; closesAt: Date | string }>(
    `SELECT p.onchain_market_id, p."closesAt"
     FROM market_proposals p
     WHERE p.status = 'APPROVED'
       AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p.onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND p.onchain_chain_id = ${NETWORK.chainId}
       AND p.visibility = 'PUBLIC'
       AND ${contractFilter}
       AND p."closesAt" <= NOW()
       AND p."closesAt" > NOW() - make_interval(days => $1)
       AND NOT EXISTS (
         SELECT 1 FROM market_lifecycle_transactions t
         WHERE t.chain_id = ${NETWORK.chainId}
           AND t.manager_address = lower(p.onchain_manager_address)
           AND t.market_id = p.onchain_market_id
           AND t.transaction_type = 'FINALIZATION'
       )
     ORDER BY p."closesAt" DESC
     LIMIT 200`,
    values,
  );
  return result.rows.map((row) => ({
    marketId: String(row.onchain_market_id),
    closesAt: new Date(row.closesAt).toISOString(),
  }));
}

export async function listPublishedMarkets(options: { limit?: number; category?: string } = {}): Promise<
  StoredMarketProposal[]
> {
  const filters = [
    "status = 'APPROVED'",
    "onchain_market_id ~ '^[1-9][0-9]*$'",
    "onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'",
    "onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'",
    `onchain_chain_id = ${NETWORK.chainId}`,
    "visibility = 'PUBLIC'",
    currentContractCondition("", { includeStale: true }),
  ];
  const values: unknown[] = [];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(category) = ${parameter} OR LOWER(category) = 'crypto' OR LOWER(category) = 'digital assets')`
      : `LOWER(category) = ${parameter}`);
  }

  // Always bounded. Callers ask for what they need: the developer API pages 100 at a time, the
  // website's list and the workers read every published market (up to a high safety ceiling).
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested)))
    : 100;
  values.push(limit);
  const limitClause = `LIMIT $${values.length}`;

  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE ${filters.join("\n       AND ")}
     ORDER BY "submittedAt" DESC
     ${limitClause}`,
    values,
  );

  // Public listings never carry a reviewer's private note.
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch one already-published market without loading the complete public catalogue. */
export async function getPublishedMarketByOnchainId(marketId: string): Promise<
  StoredMarketProposal | undefined
> {
  // Market numbers restart on each new contract, so only the current contract's market with this number is returned.
  const scope = managerScope(undefined, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE status = 'APPROVED'
       AND onchain_market_id = $1
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_chain_id = ${NETWORK.chainId}
       AND visibility = 'PUBLIC'${scope.sql}
     ORDER BY "submittedAt" DESC
     LIMIT 1`,
    [marketId, ...scope.values],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}

export async function recordOnchainPublication(input: {
  id: string;
  marketId: string;
  txHash: string;
  managerAddress: string;
  chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const existing = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (!existing.rows[0]) return undefined;
  const row = existing.rows[0] as MarketProposalRow & {
    onchain_tx_hash?: string | null;
    onchain_market_id?: string | null;
  };
  if (row.onchain_tx_hash) {
    if (row.onchain_tx_hash.toLowerCase() === input.txHash.toLowerCase() &&
        row.onchain_market_id === input.marketId) {
      return mapProposal(row);
    }
    throw new Error("Proposal already has a recorded on-chain publication.");
  }

  let result;
  try {
    result = await database.query<MarketProposalRow>(
      `UPDATE market_proposals
       SET onchain_market_id = $2,
           onchain_tx_hash = $3,
           onchain_manager_address = $4,
           onchain_chain_id = $5,
           visibility = CASE WHEN status = 'APPROVED' AND $5 = ${NETWORK.chainId} THEN 'PUBLIC' ELSE 'PRIVATE' END
       WHERE id = $1 AND status = 'APPROVED' AND onchain_tx_hash IS NULL
       RETURNING *`,
      [input.id, input.marketId, input.txHash.toLowerCase(), input.managerAddress.toLowerCase(), input.chainId],
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal.");
    }
    throw error;
  }
  if (result.rows[0]) return mapProposal(result.rows[0]);

  const latest = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (latest.rows[0]) {
    const latestRow = latest.rows[0] as MarketProposalRow & { onchain_tx_hash?: string | null; onchain_market_id?: string | null };
    if (latestRow.onchain_tx_hash?.toLowerCase() === input.txHash.toLowerCase() &&
        latestRow.onchain_market_id === input.marketId) return mapProposal(latestRow);
    if (latestRow.onchain_tx_hash) throw new Error("Proposal already has a recorded on-chain publication.");
  }
  return undefined;
}

export async function listMarketProposalsByWallet(
  walletAddress: string,
): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE "walletAddress" = $1
     ORDER BY "submittedAt" DESC`,
    [walletAddress.toLowerCase()],
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function updateMarketProposalStatus(
  id: string,
  status: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET status = $2,
         visibility = 'PRIVATE'
     WHERE id = $1
       AND status = 'PENDING_APPROVAL'
       AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
     RETURNING *`,
    [id, status],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}


export type MarketPublicationAttemptStatus =
  | "PREPARED"
  | "SUBMITTED"
  | "RECONCILIATION_REQUIRED"
  | "PUBLISHED"
  | "FAILED";

export type MarketPublicationAttempt = {
  id: number;
  proposalId: string;
  chainId: number;
  managerAddress: string;
  attemptNumber: number;
  status: MarketPublicationAttemptStatus;
  transactionHash: string | null;
  marketId: string | null;
  failureReason: string | null;
};

type MarketPublicationAttemptRow = {
  id: number;
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  attempt_number: number;
  status: MarketPublicationAttemptStatus;
  transaction_hash: string | null;
  market_id: string | null;
  failure_reason: string | null;
};

function mapPublicationAttempt(row: MarketPublicationAttemptRow): MarketPublicationAttempt {
  return {
    id: Number(row.id),
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    transactionHash: row.transaction_hash,
    marketId: row.market_id,
    failureReason: row.failure_reason,
  };
}

/** One-time compatibility migration: legacy approved proposals may have been broadcast before attempts were tracked. */
export async function seedLegacyMarketPublicationAttempts(input: {
  chainId: number;
  managerAddress: string;
}): Promise<number> {
  if (input.chainId !== 42421) throw new Error("Legacy publication reconciliation is restricted to Enugu testnet (42421).");
  const client = await database.connect();
  const migrationKey = `legacy_market_publication_attempts_${input.chainId}_${input.managerAddress.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const seeded = await client.query(
      `INSERT INTO market_publish_attempts
        (proposal_id, chain_id, manager_address, attempt_number, status, failure_reason)
       SELECT id, $1, lower($2), 1, 'RECONCILIATION_REQUIRED',
              'Legacy proposal: verify prior on-chain publication before retrying.'
         FROM market_proposals
        WHERE status = 'APPROVED'
          AND onchain_tx_hash IS NULL
          AND onchain_market_id IS NULL
       ON CONFLICT (proposal_id, chain_id, manager_address, attempt_number) DO NOTHING
       RETURNING id`,
      [input.chainId, input.managerAddress],
    );
    await client.query("COMMIT");
    return seeded.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired testnet V3 manager: the only contract that had markets broadcast before attempts were tracked. */
export const LEGACY_V3_MANAGER_ADDRESS = "0x1cdc838bff36b3af7b4af0243bc01f3c3ae319d3";
export const LEGACY_SEED_REASON = "Legacy proposal: verify prior on-chain publication before retrying.";
export const DROPPED_BACKLOG_REASON = "Set aside: marked by the retired V3 safety step for a newer contract; never sent on-chain.";

/**
 * One-time repair (owner's decision, 2 Dec 2026). When testnet moved to Markets V5, the V3-only legacy seeding also ran
 * for the V5 address and marked every approved-but-unpublished proposal "verify before retrying", so none could be
 * published. Nothing was ever sent to V5 for them. Generated (AUTOMATED) proposals in that backlog are set aside
 * (REJECTED, private) and never published; a person's proposal keeps its approval and is simply retried. Their seeded
 * attempts are closed as FAILED. Never touches the V3 address, and runs once per chain and manager.
 */
export async function dropWronglySeededBacklog(input: { chainId: number; managerAddress: string }): Promise<{ dropped: number; retried: number }> {
  const manager = input.managerAddress.toLowerCase();
  if (manager === LEGACY_V3_MANAGER_ADDRESS) return { dropped: 0, retried: 0 };
  const client = await database.connect();
  const migrationKey = `drop_wrongly_seeded_backlog_${input.chainId}_${manager}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return { dropped: 0, retried: 0 };
    }
    const closed = await client.query(
      `UPDATE market_publish_attempts SET status = 'FAILED', failure_reason = $4, updated_at = NOW()
        WHERE chain_id = $1 AND manager_address = $2 AND status = 'RECONCILIATION_REQUIRED'
          AND transaction_hash IS NULL AND failure_reason = $3
        RETURNING proposal_id`,
      [input.chainId, manager, LEGACY_SEED_REASON, DROPPED_BACKLOG_REASON],
    );
    const ids = closed.rows.map((row: { proposal_id: string }) => row.proposal_id);
    const dropped = ids.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals SET status = 'REJECTED', visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND origin = 'AUTOMATED' AND status = 'APPROVED'
          AND onchain_tx_hash IS NULL AND onchain_market_id IS NULL`,
      [ids],
    );
    await client.query("COMMIT");
    const droppedCount = Number(dropped.rowCount ?? 0);
    return { dropped: droppedCount, retried: ids.length - droppedCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getLatestMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt | undefined> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `SELECT id, proposal_id, chain_id, manager_address, attempt_number, status,
            transaction_hash, market_id, failure_reason
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
      ORDER BY attempt_number DESC LIMIT 1`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  return result.rows[0] ? mapPublicationAttempt(result.rows[0]) : undefined;
}

/** Create a durable PREPARED record before the wallet client can broadcast a transaction. */
export async function createMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `INSERT INTO market_publish_attempts
       (proposal_id, chain_id, manager_address, attempt_number, status)
     SELECT $1, $2, lower($3), COALESCE(MAX(attempt_number), 0) + 1, 'PREPARED'
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
     RETURNING id, proposal_id, chain_id, manager_address, attempt_number, status,
               transaction_hash, market_id, failure_reason`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  if (!result.rows[0]) throw new Error(`Unable to create publication attempt for proposal ${input.proposalId}.`);
  return mapPublicationAttempt(result.rows[0]);
}

export async function updateMarketPublicationAttempt(input: {
  id: number;
  status: MarketPublicationAttemptStatus;
  transactionHash?: string | null;
  marketId?: string | null;
  failureReason?: string | null;
}): Promise<void> {
  const result = await database.query(
    `UPDATE market_publish_attempts
        SET status = $2,
            transaction_hash = COALESCE($3, transaction_hash),
            market_id = COALESCE($4, market_id),
            failure_reason = $5,
            updated_at = NOW()
      WHERE id = $1`,
    [input.id, input.status, input.transactionHash ?? null, input.marketId ?? null, input.failureReason ?? null],
  );
  if (result.rowCount === 0) throw new Error(`Publication attempt ${input.id} was not found while updating its state.`);
}


// ------------------------------------------------------------------ Regional creator proposals (bot review)

/** Regional creator proposals the bot has not pre-checked yet, oldest first. */
export async function listBotReviewProposals(limit = 50): Promise<StoredMarketProposal[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND origin = 'MANUAL' AND bot_checked_at IS NULL
      ORDER BY "submittedAt" ASC LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Pending bot-review proposals from one wallet, for the per-wallet limit. */
export async function countPendingBotReviewProposals(walletAddress: string): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND lower("walletAddress") = lower($1)`,
    [walletAddress],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** True when another live proposal (waiting or approved, not yet closed) already asks the same question. */
export async function hasOpenProposalWithQuestion(question: string, excludeId: string): Promise<boolean> {
  const result = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM market_proposals
        WHERE id <> $2
          AND lower(btrim(question)) = lower(btrim($1))
          AND status IN ('PENDING_APPROVAL', 'APPROVED')
          AND "closesAt" > NOW()
     ) AS exists`,
    [question, excludeId],
  );
  return Boolean(result.rows[0]?.exists);
}

/**
 * The bot's pre-check passed: the proposal stays PENDING_APPROVAL and now waits for the owner wallet. The bot never
 * approves. Only a proposal still waiting for its check changes, so an owner decision is never overwritten.
 */
export async function markBotCheckPassed(id: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** The bot's pre-check failed: rejected with the reason, which the creator sees. */
export async function rejectBotReviewProposal(id: string, note: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED', visibility = 'PRIVATE', review_note = $2, bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** At most this many headline markets at once; pinning another unpins the oldest. */
export const MAX_HEADLINE_MARKETS = 5;

/**
 * The owner pins or unpins a published, still-open market as a headline. Pinning a sixth unpins the oldest one, so the
 * top of the Markets page never holds more than MAX_HEADLINE_MARKETS. Returns the market's new state, or null.
 */
export async function setHeadlineMarket(proposalId: string, pinned: boolean): Promise<StoredMarketProposal | null> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals SET headline_at = ${pinned ? "NOW()" : "NULL"}
      WHERE id = $1 AND status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_market_id IS NOT NULL
        AND ($2::boolean = false OR "closesAt" > NOW())
      RETURNING *`,
    [proposalId, pinned],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (pinned) {
    await database.query(
      `UPDATE market_proposals SET headline_at = NULL
        WHERE headline_at IS NOT NULL AND id NOT IN (
          SELECT id FROM market_proposals WHERE headline_at IS NOT NULL ORDER BY headline_at DESC LIMIT ${MAX_HEADLINE_MARKETS}
        )`,
    );
  }
  return mapProposal(row, { includeReview: false });
}

/**
 * One-time move (owner's decision, 7 Dec 2026, testnet switch to Asset Oracle Test USDC). Open markets published on an
 * older markets contract that nobody has staked in are cleared of their old on-chain record, so the bot publishes
 * them again, with the same question and times, on the current contract. A market with any stake is never moved.
 * Only approved, public markets closing more than 2 hours from now are moved. Runs once per chain and manager.
 */
export async function moveUnstakedOpenMarkets(input: {
  chainId: number;
  managerAddress: string;
  hasStakes: (oldManager: string, marketId: string) => Promise<boolean>;
}): Promise<{ moved: number; kept: number }> {
  const manager = input.managerAddress.toLowerCase();
  const migrationKey = `move_unstaked_open_markets_${input.chainId}_${manager}`;
  const done = await database.query("SELECT 1 FROM market_store_migrations WHERE migration_key = $1", [migrationKey]);
  if (done.rows.length > 0) return { moved: 0, kept: 0 };
  const candidates = await database.query<{ id: string; onchain_manager_address: string; onchain_market_id: string }>(
    `SELECT id, onchain_manager_address, onchain_market_id::text FROM market_proposals
      WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = $1
        AND onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
        AND lower(onchain_manager_address) <> $2
        AND "closesAt" > NOW() + INTERVAL '2 hours'`,
    [input.chainId, manager],
  );
  const movable: string[] = [];
  let kept = 0;
  for (const row of candidates.rows) {
    // Any doubt (a failed read) keeps the market where it is.
    const staked = await input.hasStakes(row.onchain_manager_address, row.onchain_market_id).catch(() => true);
    if (staked) kept += 1; else movable.push(row.id);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (claimed.rows.length === 0) {
      await client.query("ROLLBACK");
      return { moved: 0, kept: 0 };
    }
    const moved = movable.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals
          SET onchain_market_id = NULL, onchain_tx_hash = NULL, onchain_manager_address = NULL, onchain_chain_id = NULL,
              visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED' AND lower(onchain_manager_address) <> $2`,
      [movable, manager],
    );
    await client.query("COMMIT");
    return { moved: Number(moved.rowCount ?? 0), kept };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair (7 Dec 2026): the first market move kept those markets PUBLIC, but the bot only publishes generated markets
 * that are still PRIVATE (publishing makes them public), so none were published. Approved generated markets that were
 * never published on any contract go back to PRIVATE so the bot publishes them. Safe to run every time.
 */
export async function privatizeUnpublishedAutomated(): Promise<number> {
  const result = await database.query(
    `UPDATE market_proposals SET visibility = 'PRIVATE'
      WHERE origin = 'AUTOMATED' AND status = 'APPROVED' AND visibility = 'PUBLIC'
        AND onchain_market_id IS NULL AND onchain_tx_hash IS NULL AND onchain_manager_address IS NULL`,
  );
  return Number(result.rowCount ?? 0);
}

       AND onchain_market_id ~ '^[1-9][0-9]*
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_publish_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      status TEXT NOT NULL CHECK (status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED', 'FAILED')),
      transaction_hash TEXT,
      market_id TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address, attempt_number)
    )
  `);
  await database.query(`ALTER TABLE market_publish_attempts DROP CONSTRAINT IF EXISTS market_publish_attempts_chain_id_check`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_publish_attempts_recovery_idx
    ON market_publish_attempts (chain_id, manager_address, status, proposal_id)
    WHERE status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED')
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_store_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function createMarketProposal(
  input: MarketProposalInput,
  walletAddress: string,
  client?: PoolClient,
  reviewPath: "OWNER" | "BOT" = "OWNER",
): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
  (id, question, description, category, sport, "closesAt", "resolvesAt",
   "resolutionRule", "walletAddress", status, review_path)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10)
 RETURNING *`,
    [
  randomUUID(),
  input.question,
  input.description,
  input.category,
  input.sport ?? null,
  input.closesAt,
  input.resolvesAt,
  JSON.stringify(input.resolutionRule),
  walletAddress.toLowerCase(),
  reviewPath,
],
  );

  return mapProposal(result.rows[0]);
}

/** API-ingested markets are private and await approval by one authorized market maker. */
export async function createAutomatedMarketProposal(input: MarketProposalInput, client?: PoolClient): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
      (id, question, description, category, sport, "closesAt", "resolvesAt",
       "resolutionRule", "walletAddress", status, origin, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'PENDING_APPROVAL', 'AUTOMATED', 'PRIVATE')
     RETURNING *`,
    [randomUUID(), input.question, input.description, input.category, input.sport ?? null,
      input.closesAt, input.resolvesAt, JSON.stringify(input.resolutionRule)],
  );
  return mapProposal(result.rows[0]);
}

/** Approval of an automated API market is owner-only (enforced by the owner-only guard); rejection is open to market makers. */
export async function decideAutomatedMarketProposal(
  id: string,
  decision: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'AUTOMATED'
        AND status = 'PENDING_APPROVAL'
        AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
      RETURNING *`,
    [id, decision],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listAutomatedMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'AUTOMATED' AND visibility = 'PRIVATE' AND ${currentContractCondition("", options)}
      ORDER BY "submittedAt" DESC`,
  );
  return result.rows.map((row) => mapProposal(row));
}

export async function updateOwnedMarketProposal(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND lower("walletAddress") = lower($2)
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * A reviewer sends a pending proposal back to its proposer with a reason. For a paid proposal the
 * fee stays in escrow. The proposer then has a limited time to resubmit (see resubmitProposalAfterChanges).
 */
export async function requestProposalChanges(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'CHANGES_REQUESTED',
            review_note = $2,
            changes_requested_at = NOW(),
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL'
        AND onchain_tx_hash IS NULL
        AND onchain_market_id IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * The proposer's edit after a change request. It succeeds only for the wallet that submitted the
 * proposal, only while it is waiting for changes, and only inside the allowed time window, so a
 * paid proposal can never be edited after approval or rejection, or after the window has closed.
 */
export async function resubmitProposalAfterChanges(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
  windowMs: number,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND origin = 'MANUAL'
       AND lower("walletAddress") = lower($2)
       AND status = 'CHANGES_REQUESTED'
       AND changes_requested_at > NOW() - ($10::double precision * INTERVAL '1 millisecond')
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
      windowMs,
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Attach a reviewer's reason to a rejected proposal (or one waiting for changes). */
export async function setProposalReviewNote(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET review_note = $2
      WHERE id = $1
        AND status IN ('REJECTED', 'CHANGES_REQUESTED')
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Change requests that were not answered within the window. Oldest first, a small batch at a time. */
export async function listExpiredChangeRequests(windowMs: number, limit = 20): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'MANUAL'
        AND status = 'CHANGES_REQUESTED'
        AND changes_requested_at <= NOW() - ($1::double precision * INTERVAL '1 millisecond')
      ORDER BY changes_requested_at ASC
      LIMIT $2`,
    [windowMs, Math.max(1, Math.min(100, Math.floor(limit)))],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Close an unanswered change request that has no escrowed fee (a market maker's own proposal). */
export async function closeExpiredChangeRequest(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED',
            review_note = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND status = 'CHANGES_REQUESTED'
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE origin = 'MANUAL' AND ${currentContractCondition("", options)} ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

/** Approved proposals of either origin, exposed only to the owner for evidence collection. */
export async function listApprovedMarketProposalsForEvidence(): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE status = 'APPROVED' AND ${currentContractCondition()}
      ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function getMarketProposal(
  id: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [id],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Safety ceiling for one read of the published markets. */
export const MAX_PUBLISHED_MARKETS = 5000;

/**
 * Published markets on the current contract that have closed in the last `days` days and have no recorded
 * finalization yet: the ones validators may still need to vote on. The validator page reads only these from
 * the chain instead of scanning every market. Newest closing time first, at most 200.
 */
export async function listMarketsAwaitingResult(options: { days?: number; manager?: string | null } = {}): Promise<Array<{ marketId: string; closesAt: string }>> {
  const days = Math.min(60, Math.max(1, Math.trunc(Number(options.days ?? 14)) || 14));
  // The caller names the contract it reads (the site sends its own), so the market numbers always belong to it.
  const manager = typeof options.manager === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.manager.trim()) ? options.manager.trim().toLowerCase() : null;
  const values: unknown[] = [days];
  if (manager) values.push(manager);
  const contractFilter = manager ? "lower(p.onchain_manager_address) = $2" : currentContractCondition("p");
  const result = await database.query<{ onchain_market_id: string; closesAt: Date | string }>(
    `SELECT p.onchain_market_id, p."closesAt"
     FROM market_proposals p
     WHERE p.status = 'APPROVED'
       AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p.onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND p.onchain_chain_id = ${NETWORK.chainId}
       AND p.visibility = 'PUBLIC'
       AND ${contractFilter}
       AND p."closesAt" <= NOW()
       AND p."closesAt" > NOW() - make_interval(days => $1)
       AND NOT EXISTS (
         SELECT 1 FROM market_lifecycle_transactions t
         WHERE t.chain_id = ${NETWORK.chainId}
           AND t.manager_address = lower(p.onchain_manager_address)
           AND t.market_id = p.onchain_market_id
           AND t.transaction_type = 'FINALIZATION'
       )
     ORDER BY p."closesAt" DESC
     LIMIT 200`,
    values,
  );
  return result.rows.map((row) => ({
    marketId: String(row.onchain_market_id),
    closesAt: new Date(row.closesAt).toISOString(),
  }));
}

export async function listPublishedMarkets(options: { limit?: number; category?: string } = {}): Promise<
  StoredMarketProposal[]
> {
  const filters = [
    "status = 'APPROVED'",
    "onchain_market_id ~ '^[1-9][0-9]*$'",
    "onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'",
    "onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'",
    `onchain_chain_id = ${NETWORK.chainId}`,
    "visibility = 'PUBLIC'",
    currentContractCondition("", { includeStale: true }),
  ];
  const values: unknown[] = [];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(category) = ${parameter} OR LOWER(category) = 'crypto' OR LOWER(category) = 'digital assets')`
      : `LOWER(category) = ${parameter}`);
  }

  // Always bounded. Callers ask for what they need: the developer API pages 100 at a time, the
  // website's list and the workers read every published market (up to a high safety ceiling).
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested)))
    : 100;
  values.push(limit);
  const limitClause = `LIMIT $${values.length}`;

  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE ${filters.join("\n       AND ")}
     ORDER BY "submittedAt" DESC
     ${limitClause}`,
    values,
  );

  // Public listings never carry a reviewer's private note.
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch one already-published market without loading the complete public catalogue. */
export async function getPublishedMarketByOnchainId(marketId: string): Promise<
  StoredMarketProposal | undefined
> {
  // Market numbers restart on each new contract, so only the current contract's market with this number is returned.
  const scope = managerScope(undefined, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE status = 'APPROVED'
       AND onchain_market_id = $1
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_chain_id = ${NETWORK.chainId}
       AND visibility = 'PUBLIC'${scope.sql}
     ORDER BY "submittedAt" DESC
     LIMIT 1`,
    [marketId, ...scope.values],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}

export async function recordOnchainPublication(input: {
  id: string;
  marketId: string;
  txHash: string;
  managerAddress: string;
  chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const existing = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (!existing.rows[0]) return undefined;
  const row = existing.rows[0] as MarketProposalRow & {
    onchain_tx_hash?: string | null;
    onchain_market_id?: string | null;
  };
  if (row.onchain_tx_hash) {
    if (row.onchain_tx_hash.toLowerCase() === input.txHash.toLowerCase() &&
        row.onchain_market_id === input.marketId) {
      return mapProposal(row);
    }
    throw new Error("Proposal already has a recorded on-chain publication.");
  }

  let result;
  try {
    result = await database.query<MarketProposalRow>(
      `UPDATE market_proposals
       SET onchain_market_id = $2,
           onchain_tx_hash = $3,
           onchain_manager_address = $4,
           onchain_chain_id = $5,
           visibility = CASE WHEN status = 'APPROVED' AND $5 = ${NETWORK.chainId} THEN 'PUBLIC' ELSE 'PRIVATE' END
       WHERE id = $1 AND status = 'APPROVED' AND onchain_tx_hash IS NULL
       RETURNING *`,
      [input.id, input.marketId, input.txHash.toLowerCase(), input.managerAddress.toLowerCase(), input.chainId],
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal.");
    }
    throw error;
  }
  if (result.rows[0]) return mapProposal(result.rows[0]);

  const latest = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (latest.rows[0]) {
    const latestRow = latest.rows[0] as MarketProposalRow & { onchain_tx_hash?: string | null; onchain_market_id?: string | null };
    if (latestRow.onchain_tx_hash?.toLowerCase() === input.txHash.toLowerCase() &&
        latestRow.onchain_market_id === input.marketId) return mapProposal(latestRow);
    if (latestRow.onchain_tx_hash) throw new Error("Proposal already has a recorded on-chain publication.");
  }
  return undefined;
}

export async function listMarketProposalsByWallet(
  walletAddress: string,
): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE "walletAddress" = $1
     ORDER BY "submittedAt" DESC`,
    [walletAddress.toLowerCase()],
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function updateMarketProposalStatus(
  id: string,
  status: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET status = $2,
         visibility = 'PRIVATE'
     WHERE id = $1
       AND status = 'PENDING_APPROVAL'
       AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
     RETURNING *`,
    [id, status],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}


export type MarketPublicationAttemptStatus =
  | "PREPARED"
  | "SUBMITTED"
  | "RECONCILIATION_REQUIRED"
  | "PUBLISHED"
  | "FAILED";

export type MarketPublicationAttempt = {
  id: number;
  proposalId: string;
  chainId: number;
  managerAddress: string;
  attemptNumber: number;
  status: MarketPublicationAttemptStatus;
  transactionHash: string | null;
  marketId: string | null;
  failureReason: string | null;
};

type MarketPublicationAttemptRow = {
  id: number;
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  attempt_number: number;
  status: MarketPublicationAttemptStatus;
  transaction_hash: string | null;
  market_id: string | null;
  failure_reason: string | null;
};

function mapPublicationAttempt(row: MarketPublicationAttemptRow): MarketPublicationAttempt {
  return {
    id: Number(row.id),
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    transactionHash: row.transaction_hash,
    marketId: row.market_id,
    failureReason: row.failure_reason,
  };
}

/** One-time compatibility migration: legacy approved proposals may have been broadcast before attempts were tracked. */
export async function seedLegacyMarketPublicationAttempts(input: {
  chainId: number;
  managerAddress: string;
}): Promise<number> {
  if (input.chainId !== 42421) throw new Error("Legacy publication reconciliation is restricted to Enugu testnet (42421).");
  const client = await database.connect();
  const migrationKey = `legacy_market_publication_attempts_${input.chainId}_${input.managerAddress.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const seeded = await client.query(
      `INSERT INTO market_publish_attempts
        (proposal_id, chain_id, manager_address, attempt_number, status, failure_reason)
       SELECT id, $1, lower($2), 1, 'RECONCILIATION_REQUIRED',
              'Legacy proposal: verify prior on-chain publication before retrying.'
         FROM market_proposals
        WHERE status = 'APPROVED'
          AND onchain_tx_hash IS NULL
          AND onchain_market_id IS NULL
       ON CONFLICT (proposal_id, chain_id, manager_address, attempt_number) DO NOTHING
       RETURNING id`,
      [input.chainId, input.managerAddress],
    );
    await client.query("COMMIT");
    return seeded.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired testnet V3 manager: the only contract that had markets broadcast before attempts were tracked. */
export const LEGACY_V3_MANAGER_ADDRESS = "0x1cdc838bff36b3af7b4af0243bc01f3c3ae319d3";
export const LEGACY_SEED_REASON = "Legacy proposal: verify prior on-chain publication before retrying.";
export const DROPPED_BACKLOG_REASON = "Set aside: marked by the retired V3 safety step for a newer contract; never sent on-chain.";

/**
 * One-time repair (owner's decision, 2 Dec 2026). When testnet moved to Markets V5, the V3-only legacy seeding also ran
 * for the V5 address and marked every approved-but-unpublished proposal "verify before retrying", so none could be
 * published. Nothing was ever sent to V5 for them. Generated (AUTOMATED) proposals in that backlog are set aside
 * (REJECTED, private) and never published; a person's proposal keeps its approval and is simply retried. Their seeded
 * attempts are closed as FAILED. Never touches the V3 address, and runs once per chain and manager.
 */
export async function dropWronglySeededBacklog(input: { chainId: number; managerAddress: string }): Promise<{ dropped: number; retried: number }> {
  const manager = input.managerAddress.toLowerCase();
  if (manager === LEGACY_V3_MANAGER_ADDRESS) return { dropped: 0, retried: 0 };
  const client = await database.connect();
  const migrationKey = `drop_wrongly_seeded_backlog_${input.chainId}_${manager}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return { dropped: 0, retried: 0 };
    }
    const closed = await client.query(
      `UPDATE market_publish_attempts SET status = 'FAILED', failure_reason = $4, updated_at = NOW()
        WHERE chain_id = $1 AND manager_address = $2 AND status = 'RECONCILIATION_REQUIRED'
          AND transaction_hash IS NULL AND failure_reason = $3
        RETURNING proposal_id`,
      [input.chainId, manager, LEGACY_SEED_REASON, DROPPED_BACKLOG_REASON],
    );
    const ids = closed.rows.map((row: { proposal_id: string }) => row.proposal_id);
    const dropped = ids.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals SET status = 'REJECTED', visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND origin = 'AUTOMATED' AND status = 'APPROVED'
          AND onchain_tx_hash IS NULL AND onchain_market_id IS NULL`,
      [ids],
    );
    await client.query("COMMIT");
    const droppedCount = Number(dropped.rowCount ?? 0);
    return { dropped: droppedCount, retried: ids.length - droppedCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getLatestMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt | undefined> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `SELECT id, proposal_id, chain_id, manager_address, attempt_number, status,
            transaction_hash, market_id, failure_reason
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
      ORDER BY attempt_number DESC LIMIT 1`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  return result.rows[0] ? mapPublicationAttempt(result.rows[0]) : undefined;
}

/** Create a durable PREPARED record before the wallet client can broadcast a transaction. */
export async function createMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `INSERT INTO market_publish_attempts
       (proposal_id, chain_id, manager_address, attempt_number, status)
     SELECT $1, $2, lower($3), COALESCE(MAX(attempt_number), 0) + 1, 'PREPARED'
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
     RETURNING id, proposal_id, chain_id, manager_address, attempt_number, status,
               transaction_hash, market_id, failure_reason`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  if (!result.rows[0]) throw new Error(`Unable to create publication attempt for proposal ${input.proposalId}.`);
  return mapPublicationAttempt(result.rows[0]);
}

export async function updateMarketPublicationAttempt(input: {
  id: number;
  status: MarketPublicationAttemptStatus;
  transactionHash?: string | null;
  marketId?: string | null;
  failureReason?: string | null;
}): Promise<void> {
  const result = await database.query(
    `UPDATE market_publish_attempts
        SET status = $2,
            transaction_hash = COALESCE($3, transaction_hash),
            market_id = COALESCE($4, market_id),
            failure_reason = $5,
            updated_at = NOW()
      WHERE id = $1`,
    [input.id, input.status, input.transactionHash ?? null, input.marketId ?? null, input.failureReason ?? null],
  );
  if (result.rowCount === 0) throw new Error(`Publication attempt ${input.id} was not found while updating its state.`);
}


// ------------------------------------------------------------------ Regional creator proposals (bot review)

/** Regional creator proposals the bot has not pre-checked yet, oldest first. */
export async function listBotReviewProposals(limit = 50): Promise<StoredMarketProposal[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND origin = 'MANUAL' AND bot_checked_at IS NULL
      ORDER BY "submittedAt" ASC LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Pending bot-review proposals from one wallet, for the per-wallet limit. */
export async function countPendingBotReviewProposals(walletAddress: string): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND lower("walletAddress") = lower($1)`,
    [walletAddress],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** True when another live proposal (waiting or approved, not yet closed) already asks the same question. */
export async function hasOpenProposalWithQuestion(question: string, excludeId: string): Promise<boolean> {
  const result = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM market_proposals
        WHERE id <> $2
          AND lower(btrim(question)) = lower(btrim($1))
          AND status IN ('PENDING_APPROVAL', 'APPROVED')
          AND "closesAt" > NOW()
     ) AS exists`,
    [question, excludeId],
  );
  return Boolean(result.rows[0]?.exists);
}

/**
 * The bot's pre-check passed: the proposal stays PENDING_APPROVAL and now waits for the owner wallet. The bot never
 * approves. Only a proposal still waiting for its check changes, so an owner decision is never overwritten.
 */
export async function markBotCheckPassed(id: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** The bot's pre-check failed: rejected with the reason, which the creator sees. */
export async function rejectBotReviewProposal(id: string, note: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED', visibility = 'PRIVATE', review_note = $2, bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** At most this many headline markets at once; pinning another unpins the oldest. */
export const MAX_HEADLINE_MARKETS = 5;

/**
 * The owner pins or unpins a published, still-open market as a headline. Pinning a sixth unpins the oldest one, so the
 * top of the Markets page never holds more than MAX_HEADLINE_MARKETS. Returns the market's new state, or null.
 */
export async function setHeadlineMarket(proposalId: string, pinned: boolean): Promise<StoredMarketProposal | null> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals SET headline_at = ${pinned ? "NOW()" : "NULL"}
      WHERE id = $1 AND status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_market_id IS NOT NULL
        AND ($2::boolean = false OR "closesAt" > NOW())
      RETURNING *`,
    [proposalId, pinned],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (pinned) {
    await database.query(
      `UPDATE market_proposals SET headline_at = NULL
        WHERE headline_at IS NOT NULL AND id NOT IN (
          SELECT id FROM market_proposals WHERE headline_at IS NOT NULL ORDER BY headline_at DESC LIMIT ${MAX_HEADLINE_MARKETS}
        )`,
    );
  }
  return mapProposal(row, { includeReview: false });
}

/**
 * One-time move (owner's decision, 7 Dec 2026, testnet switch to Asset Oracle Test USDC). Open markets published on an
 * older markets contract that nobody has staked in are cleared of their old on-chain record, so the bot publishes
 * them again, with the same question and times, on the current contract. A market with any stake is never moved.
 * Only approved, public markets closing more than 2 hours from now are moved. Runs once per chain and manager.
 */
export async function moveUnstakedOpenMarkets(input: {
  chainId: number;
  managerAddress: string;
  hasStakes: (oldManager: string, marketId: string) => Promise<boolean>;
}): Promise<{ moved: number; kept: number }> {
  const manager = input.managerAddress.toLowerCase();
  const migrationKey = `move_unstaked_open_markets_${input.chainId}_${manager}`;
  const done = await database.query("SELECT 1 FROM market_store_migrations WHERE migration_key = $1", [migrationKey]);
  if (done.rows.length > 0) return { moved: 0, kept: 0 };
  const candidates = await database.query<{ id: string; onchain_manager_address: string; onchain_market_id: string }>(
    `SELECT id, onchain_manager_address, onchain_market_id::text FROM market_proposals
      WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = $1
        AND onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
        AND lower(onchain_manager_address) <> $2
        AND "closesAt" > NOW() + INTERVAL '2 hours'`,
    [input.chainId, manager],
  );
  const movable: string[] = [];
  let kept = 0;
  for (const row of candidates.rows) {
    // Any doubt (a failed read) keeps the market where it is.
    const staked = await input.hasStakes(row.onchain_manager_address, row.onchain_market_id).catch(() => true);
    if (staked) kept += 1; else movable.push(row.id);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (claimed.rows.length === 0) {
      await client.query("ROLLBACK");
      return { moved: 0, kept: 0 };
    }
    const moved = movable.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals
          SET onchain_market_id = NULL, onchain_tx_hash = NULL, onchain_manager_address = NULL, onchain_chain_id = NULL,
              visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED' AND lower(onchain_manager_address) <> $2`,
      [movable, manager],
    );
    await client.query("COMMIT");
    return { moved: Number(moved.rowCount ?? 0), kept };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair (7 Dec 2026): the first market move kept those markets PUBLIC, but the bot only publishes generated markets
 * that are still PRIVATE (publishing makes them public), so none were published. Approved generated markets that were
 * never published on any contract go back to PRIVATE so the bot publishes them. Safe to run every time.
 */
export async function privatizeUnpublishedAutomated(): Promise<number> {
  const result = await database.query(
    `UPDATE market_proposals SET visibility = 'PRIVATE'
      WHERE origin = 'AUTOMATED' AND status = 'APPROVED' AND visibility = 'PUBLIC'
        AND onchain_market_id IS NULL AND onchain_tx_hash IS NULL AND onchain_manager_address IS NULL`,
  );
  return Number(result.rowCount ?? 0);
}

       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_publish_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      status TEXT NOT NULL CHECK (status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED', 'FAILED')),
      transaction_hash TEXT,
      market_id TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address, attempt_number)
    )
  `);
  await database.query(`ALTER TABLE market_publish_attempts DROP CONSTRAINT IF EXISTS market_publish_attempts_chain_id_check`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_publish_attempts_recovery_idx
    ON market_publish_attempts (chain_id, manager_address, status, proposal_id)
    WHERE status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED')
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_store_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function createMarketProposal(
  input: MarketProposalInput,
  walletAddress: string,
  client?: PoolClient,
  reviewPath: "OWNER" | "BOT" = "OWNER",
): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
  (id, question, description, category, sport, "closesAt", "resolvesAt",
   "resolutionRule", "walletAddress", status, review_path)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10)
 RETURNING *`,
    [
  randomUUID(),
  input.question,
  input.description,
  input.category,
  input.sport ?? null,
  input.closesAt,
  input.resolvesAt,
  JSON.stringify(input.resolutionRule),
  walletAddress.toLowerCase(),
  reviewPath,
],
  );

  return mapProposal(result.rows[0]);
}

/** API-ingested markets are private and await approval by one authorized market maker. */
export async function createAutomatedMarketProposal(input: MarketProposalInput, client?: PoolClient): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
      (id, question, description, category, sport, "closesAt", "resolvesAt",
       "resolutionRule", "walletAddress", status, origin, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'PENDING_APPROVAL', 'AUTOMATED', 'PRIVATE')
     RETURNING *`,
    [randomUUID(), input.question, input.description, input.category, input.sport ?? null,
      input.closesAt, input.resolvesAt, JSON.stringify(input.resolutionRule)],
  );
  return mapProposal(result.rows[0]);
}

/** Approval of an automated API market is owner-only (enforced by the owner-only guard); rejection is open to market makers. */
export async function decideAutomatedMarketProposal(
  id: string,
  decision: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'AUTOMATED'
        AND status = 'PENDING_APPROVAL'
        AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
      RETURNING *`,
    [id, decision],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listAutomatedMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'AUTOMATED' AND visibility = 'PRIVATE' AND ${currentContractCondition("", options)}
      ORDER BY "submittedAt" DESC`,
  );
  return result.rows.map((row) => mapProposal(row));
}

export async function updateOwnedMarketProposal(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND lower("walletAddress") = lower($2)
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * A reviewer sends a pending proposal back to its proposer with a reason. For a paid proposal the
 * fee stays in escrow. The proposer then has a limited time to resubmit (see resubmitProposalAfterChanges).
 */
export async function requestProposalChanges(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'CHANGES_REQUESTED',
            review_note = $2,
            changes_requested_at = NOW(),
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL'
        AND onchain_tx_hash IS NULL
        AND onchain_market_id IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * The proposer's edit after a change request. It succeeds only for the wallet that submitted the
 * proposal, only while it is waiting for changes, and only inside the allowed time window, so a
 * paid proposal can never be edited after approval or rejection, or after the window has closed.
 */
export async function resubmitProposalAfterChanges(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
  windowMs: number,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND origin = 'MANUAL'
       AND lower("walletAddress") = lower($2)
       AND status = 'CHANGES_REQUESTED'
       AND changes_requested_at > NOW() - ($10::double precision * INTERVAL '1 millisecond')
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
      windowMs,
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Attach a reviewer's reason to a rejected proposal (or one waiting for changes). */
export async function setProposalReviewNote(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET review_note = $2
      WHERE id = $1
        AND status IN ('REJECTED', 'CHANGES_REQUESTED')
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Change requests that were not answered within the window. Oldest first, a small batch at a time. */
export async function listExpiredChangeRequests(windowMs: number, limit = 20): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'MANUAL'
        AND status = 'CHANGES_REQUESTED'
        AND changes_requested_at <= NOW() - ($1::double precision * INTERVAL '1 millisecond')
      ORDER BY changes_requested_at ASC
      LIMIT $2`,
    [windowMs, Math.max(1, Math.min(100, Math.floor(limit)))],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Close an unanswered change request that has no escrowed fee (a market maker's own proposal). */
export async function closeExpiredChangeRequest(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED',
            review_note = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND status = 'CHANGES_REQUESTED'
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE origin = 'MANUAL' AND ${currentContractCondition("", options)} ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

/** Approved proposals of either origin, exposed only to the owner for evidence collection. */
export async function listApprovedMarketProposalsForEvidence(): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE status = 'APPROVED' AND ${currentContractCondition()}
      ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function getMarketProposal(
  id: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [id],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Safety ceiling for one read of the published markets. */
export const MAX_PUBLISHED_MARKETS = 5000;

/**
 * Published markets on the current contract that have closed in the last `days` days and have no recorded
 * finalization yet: the ones validators may still need to vote on. The validator page reads only these from
 * the chain instead of scanning every market. Newest closing time first, at most 200.
 */
export async function listMarketsAwaitingResult(options: { days?: number; manager?: string | null } = {}): Promise<Array<{ marketId: string; closesAt: string }>> {
  const days = Math.min(60, Math.max(1, Math.trunc(Number(options.days ?? 14)) || 14));
  // The caller names the contract it reads (the site sends its own), so the market numbers always belong to it.
  const manager = typeof options.manager === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.manager.trim()) ? options.manager.trim().toLowerCase() : null;
  const values: unknown[] = [days];
  if (manager) values.push(manager);
  const contractFilter = manager ? "lower(p.onchain_manager_address) = $2" : currentContractCondition("p");
  const result = await database.query<{ onchain_market_id: string; closesAt: Date | string }>(
    `SELECT p.onchain_market_id, p."closesAt"
     FROM market_proposals p
     WHERE p.status = 'APPROVED'
       AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p.onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND p.onchain_chain_id = ${NETWORK.chainId}
       AND p.visibility = 'PUBLIC'
       AND ${contractFilter}
       AND p."closesAt" <= NOW()
       AND p."closesAt" > NOW() - make_interval(days => $1)
       AND NOT EXISTS (
         SELECT 1 FROM market_lifecycle_transactions t
         WHERE t.chain_id = ${NETWORK.chainId}
           AND t.manager_address = lower(p.onchain_manager_address)
           AND t.market_id = p.onchain_market_id
           AND t.transaction_type = 'FINALIZATION'
       )
     ORDER BY p."closesAt" DESC
     LIMIT 200`,
    values,
  );
  return result.rows.map((row) => ({
    marketId: String(row.onchain_market_id),
    closesAt: new Date(row.closesAt).toISOString(),
  }));
}

export async function listPublishedMarkets(options: { limit?: number; category?: string } = {}): Promise<
  StoredMarketProposal[]
> {
  const filters = [
    "status = 'APPROVED'",
    "onchain_market_id ~ '^[1-9][0-9]*$'",
    "onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'",
    "onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'",
    `onchain_chain_id = ${NETWORK.chainId}`,
    "visibility = 'PUBLIC'",
    currentContractCondition("", { includeStale: true }),
  ];
  const values: unknown[] = [];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(category) = ${parameter} OR LOWER(category) = 'crypto' OR LOWER(category) = 'digital assets')`
      : `LOWER(category) = ${parameter}`);
  }

  // Always bounded. Callers ask for what they need: the developer API pages 100 at a time, the
  // website's list and the workers read every published market (up to a high safety ceiling).
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested)))
    : 100;
  values.push(limit);
  const limitClause = `LIMIT $${values.length}`;

  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE ${filters.join("\n       AND ")}
     ORDER BY "submittedAt" DESC
     ${limitClause}`,
    values,
  );

  // Public listings never carry a reviewer's private note.
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch one already-published market without loading the complete public catalogue. */
export async function getPublishedMarketByOnchainId(marketId: string): Promise<
  StoredMarketProposal | undefined
> {
  // Market numbers restart on each new contract, so only the current contract's market with this number is returned.
  const scope = managerScope(undefined, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE status = 'APPROVED'
       AND onchain_market_id = $1
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_chain_id = ${NETWORK.chainId}
       AND visibility = 'PUBLIC'${scope.sql}
     ORDER BY "submittedAt" DESC
     LIMIT 1`,
    [marketId, ...scope.values],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}

export async function recordOnchainPublication(input: {
  id: string;
  marketId: string;
  txHash: string;
  managerAddress: string;
  chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const existing = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (!existing.rows[0]) return undefined;
  const row = existing.rows[0] as MarketProposalRow & {
    onchain_tx_hash?: string | null;
    onchain_market_id?: string | null;
  };
  if (row.onchain_tx_hash) {
    if (row.onchain_tx_hash.toLowerCase() === input.txHash.toLowerCase() &&
        row.onchain_market_id === input.marketId) {
      return mapProposal(row);
    }
    throw new Error("Proposal already has a recorded on-chain publication.");
  }

  let result;
  try {
    result = await database.query<MarketProposalRow>(
      `UPDATE market_proposals
       SET onchain_market_id = $2,
           onchain_tx_hash = $3,
           onchain_manager_address = $4,
           onchain_chain_id = $5,
           visibility = CASE WHEN status = 'APPROVED' AND $5 = ${NETWORK.chainId} THEN 'PUBLIC' ELSE 'PRIVATE' END
       WHERE id = $1 AND status = 'APPROVED' AND onchain_tx_hash IS NULL
       RETURNING *`,
      [input.id, input.marketId, input.txHash.toLowerCase(), input.managerAddress.toLowerCase(), input.chainId],
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal.");
    }
    throw error;
  }
  if (result.rows[0]) return mapProposal(result.rows[0]);

  const latest = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (latest.rows[0]) {
    const latestRow = latest.rows[0] as MarketProposalRow & { onchain_tx_hash?: string | null; onchain_market_id?: string | null };
    if (latestRow.onchain_tx_hash?.toLowerCase() === input.txHash.toLowerCase() &&
        latestRow.onchain_market_id === input.marketId) return mapProposal(latestRow);
    if (latestRow.onchain_tx_hash) throw new Error("Proposal already has a recorded on-chain publication.");
  }
  return undefined;
}

export async function listMarketProposalsByWallet(
  walletAddress: string,
): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE "walletAddress" = $1
     ORDER BY "submittedAt" DESC`,
    [walletAddress.toLowerCase()],
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function updateMarketProposalStatus(
  id: string,
  status: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET status = $2,
         visibility = 'PRIVATE'
     WHERE id = $1
       AND status = 'PENDING_APPROVAL'
       AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
     RETURNING *`,
    [id, status],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}


export type MarketPublicationAttemptStatus =
  | "PREPARED"
  | "SUBMITTED"
  | "RECONCILIATION_REQUIRED"
  | "PUBLISHED"
  | "FAILED";

export type MarketPublicationAttempt = {
  id: number;
  proposalId: string;
  chainId: number;
  managerAddress: string;
  attemptNumber: number;
  status: MarketPublicationAttemptStatus;
  transactionHash: string | null;
  marketId: string | null;
  failureReason: string | null;
};

type MarketPublicationAttemptRow = {
  id: number;
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  attempt_number: number;
  status: MarketPublicationAttemptStatus;
  transaction_hash: string | null;
  market_id: string | null;
  failure_reason: string | null;
};

function mapPublicationAttempt(row: MarketPublicationAttemptRow): MarketPublicationAttempt {
  return {
    id: Number(row.id),
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    transactionHash: row.transaction_hash,
    marketId: row.market_id,
    failureReason: row.failure_reason,
  };
}

/** One-time compatibility migration: legacy approved proposals may have been broadcast before attempts were tracked. */
export async function seedLegacyMarketPublicationAttempts(input: {
  chainId: number;
  managerAddress: string;
}): Promise<number> {
  if (input.chainId !== 42421) throw new Error("Legacy publication reconciliation is restricted to Enugu testnet (42421).");
  const client = await database.connect();
  const migrationKey = `legacy_market_publication_attempts_${input.chainId}_${input.managerAddress.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const seeded = await client.query(
      `INSERT INTO market_publish_attempts
        (proposal_id, chain_id, manager_address, attempt_number, status, failure_reason)
       SELECT id, $1, lower($2), 1, 'RECONCILIATION_REQUIRED',
              'Legacy proposal: verify prior on-chain publication before retrying.'
         FROM market_proposals
        WHERE status = 'APPROVED'
          AND onchain_tx_hash IS NULL
          AND onchain_market_id IS NULL
       ON CONFLICT (proposal_id, chain_id, manager_address, attempt_number) DO NOTHING
       RETURNING id`,
      [input.chainId, input.managerAddress],
    );
    await client.query("COMMIT");
    return seeded.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired testnet V3 manager: the only contract that had markets broadcast before attempts were tracked. */
export const LEGACY_V3_MANAGER_ADDRESS = "0x1cdc838bff36b3af7b4af0243bc01f3c3ae319d3";
export const LEGACY_SEED_REASON = "Legacy proposal: verify prior on-chain publication before retrying.";
export const DROPPED_BACKLOG_REASON = "Set aside: marked by the retired V3 safety step for a newer contract; never sent on-chain.";

/**
 * One-time repair (owner's decision, 2 Dec 2026). When testnet moved to Markets V5, the V3-only legacy seeding also ran
 * for the V5 address and marked every approved-but-unpublished proposal "verify before retrying", so none could be
 * published. Nothing was ever sent to V5 for them. Generated (AUTOMATED) proposals in that backlog are set aside
 * (REJECTED, private) and never published; a person's proposal keeps its approval and is simply retried. Their seeded
 * attempts are closed as FAILED. Never touches the V3 address, and runs once per chain and manager.
 */
export async function dropWronglySeededBacklog(input: { chainId: number; managerAddress: string }): Promise<{ dropped: number; retried: number }> {
  const manager = input.managerAddress.toLowerCase();
  if (manager === LEGACY_V3_MANAGER_ADDRESS) return { dropped: 0, retried: 0 };
  const client = await database.connect();
  const migrationKey = `drop_wrongly_seeded_backlog_${input.chainId}_${manager}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return { dropped: 0, retried: 0 };
    }
    const closed = await client.query(
      `UPDATE market_publish_attempts SET status = 'FAILED', failure_reason = $4, updated_at = NOW()
        WHERE chain_id = $1 AND manager_address = $2 AND status = 'RECONCILIATION_REQUIRED'
          AND transaction_hash IS NULL AND failure_reason = $3
        RETURNING proposal_id`,
      [input.chainId, manager, LEGACY_SEED_REASON, DROPPED_BACKLOG_REASON],
    );
    const ids = closed.rows.map((row: { proposal_id: string }) => row.proposal_id);
    const dropped = ids.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals SET status = 'REJECTED', visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND origin = 'AUTOMATED' AND status = 'APPROVED'
          AND onchain_tx_hash IS NULL AND onchain_market_id IS NULL`,
      [ids],
    );
    await client.query("COMMIT");
    const droppedCount = Number(dropped.rowCount ?? 0);
    return { dropped: droppedCount, retried: ids.length - droppedCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getLatestMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt | undefined> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `SELECT id, proposal_id, chain_id, manager_address, attempt_number, status,
            transaction_hash, market_id, failure_reason
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
      ORDER BY attempt_number DESC LIMIT 1`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  return result.rows[0] ? mapPublicationAttempt(result.rows[0]) : undefined;
}

/** Create a durable PREPARED record before the wallet client can broadcast a transaction. */
export async function createMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `INSERT INTO market_publish_attempts
       (proposal_id, chain_id, manager_address, attempt_number, status)
     SELECT $1, $2, lower($3), COALESCE(MAX(attempt_number), 0) + 1, 'PREPARED'
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
     RETURNING id, proposal_id, chain_id, manager_address, attempt_number, status,
               transaction_hash, market_id, failure_reason`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  if (!result.rows[0]) throw new Error(`Unable to create publication attempt for proposal ${input.proposalId}.`);
  return mapPublicationAttempt(result.rows[0]);
}

export async function updateMarketPublicationAttempt(input: {
  id: number;
  status: MarketPublicationAttemptStatus;
  transactionHash?: string | null;
  marketId?: string | null;
  failureReason?: string | null;
}): Promise<void> {
  const result = await database.query(
    `UPDATE market_publish_attempts
        SET status = $2,
            transaction_hash = COALESCE($3, transaction_hash),
            market_id = COALESCE($4, market_id),
            failure_reason = $5,
            updated_at = NOW()
      WHERE id = $1`,
    [input.id, input.status, input.transactionHash ?? null, input.marketId ?? null, input.failureReason ?? null],
  );
  if (result.rowCount === 0) throw new Error(`Publication attempt ${input.id} was not found while updating its state.`);
}


// ------------------------------------------------------------------ Regional creator proposals (bot review)

/** Regional creator proposals the bot has not pre-checked yet, oldest first. */
export async function listBotReviewProposals(limit = 50): Promise<StoredMarketProposal[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND origin = 'MANUAL' AND bot_checked_at IS NULL
      ORDER BY "submittedAt" ASC LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Pending bot-review proposals from one wallet, for the per-wallet limit. */
export async function countPendingBotReviewProposals(walletAddress: string): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND lower("walletAddress") = lower($1)`,
    [walletAddress],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** True when another live proposal (waiting or approved, not yet closed) already asks the same question. */
export async function hasOpenProposalWithQuestion(question: string, excludeId: string): Promise<boolean> {
  const result = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM market_proposals
        WHERE id <> $2
          AND lower(btrim(question)) = lower(btrim($1))
          AND status IN ('PENDING_APPROVAL', 'APPROVED')
          AND "closesAt" > NOW()
     ) AS exists`,
    [question, excludeId],
  );
  return Boolean(result.rows[0]?.exists);
}

/**
 * The bot's pre-check passed: the proposal stays PENDING_APPROVAL and now waits for the owner wallet. The bot never
 * approves. Only a proposal still waiting for its check changes, so an owner decision is never overwritten.
 */
export async function markBotCheckPassed(id: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** The bot's pre-check failed: rejected with the reason, which the creator sees. */
export async function rejectBotReviewProposal(id: string, note: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED', visibility = 'PRIVATE', review_note = $2, bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** At most this many headline markets at once; pinning another unpins the oldest. */
export const MAX_HEADLINE_MARKETS = 5;

/**
 * The owner pins or unpins a published, still-open market as a headline. Pinning a sixth unpins the oldest one, so the
 * top of the Markets page never holds more than MAX_HEADLINE_MARKETS. Returns the market's new state, or null.
 */
export async function setHeadlineMarket(proposalId: string, pinned: boolean): Promise<StoredMarketProposal | null> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals SET headline_at = ${pinned ? "NOW()" : "NULL"}
      WHERE id = $1 AND status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_market_id IS NOT NULL
        AND ($2::boolean = false OR "closesAt" > NOW())
      RETURNING *`,
    [proposalId, pinned],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (pinned) {
    await database.query(
      `UPDATE market_proposals SET headline_at = NULL
        WHERE headline_at IS NOT NULL AND id NOT IN (
          SELECT id FROM market_proposals WHERE headline_at IS NOT NULL ORDER BY headline_at DESC LIMIT ${MAX_HEADLINE_MARKETS}
        )`,
    );
  }
  return mapProposal(row, { includeReview: false });
}

/**
 * One-time move (owner's decision, 7 Dec 2026, testnet switch to Asset Oracle Test USDC). Open markets published on an
 * older markets contract that nobody has staked in are cleared of their old on-chain record, so the bot publishes
 * them again, with the same question and times, on the current contract. A market with any stake is never moved.
 * Only approved, public markets closing more than 2 hours from now are moved. Runs once per chain and manager.
 */
export async function moveUnstakedOpenMarkets(input: {
  chainId: number;
  managerAddress: string;
  hasStakes: (oldManager: string, marketId: string) => Promise<boolean>;
}): Promise<{ moved: number; kept: number }> {
  const manager = input.managerAddress.toLowerCase();
  const migrationKey = `move_unstaked_open_markets_${input.chainId}_${manager}`;
  const done = await database.query("SELECT 1 FROM market_store_migrations WHERE migration_key = $1", [migrationKey]);
  if (done.rows.length > 0) return { moved: 0, kept: 0 };
  const candidates = await database.query<{ id: string; onchain_manager_address: string; onchain_market_id: string }>(
    `SELECT id, onchain_manager_address, onchain_market_id::text FROM market_proposals
      WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = $1
        AND onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
        AND lower(onchain_manager_address) <> $2
        AND "closesAt" > NOW() + INTERVAL '2 hours'`,
    [input.chainId, manager],
  );
  const movable: string[] = [];
  let kept = 0;
  for (const row of candidates.rows) {
    // Any doubt (a failed read) keeps the market where it is.
    const staked = await input.hasStakes(row.onchain_manager_address, row.onchain_market_id).catch(() => true);
    if (staked) kept += 1; else movable.push(row.id);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (claimed.rows.length === 0) {
      await client.query("ROLLBACK");
      return { moved: 0, kept: 0 };
    }
    const moved = movable.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals
          SET onchain_market_id = NULL, onchain_tx_hash = NULL, onchain_manager_address = NULL, onchain_chain_id = NULL,
              visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED' AND lower(onchain_manager_address) <> $2`,
      [movable, manager],
    );
    await client.query("COMMIT");
    return { moved: Number(moved.rowCount ?? 0), kept };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair (7 Dec 2026): the first market move kept those markets PUBLIC, but the bot only publishes generated markets
 * that are still PRIVATE (publishing makes them public), so none were published. Approved generated markets that were
 * never published on any contract go back to PRIVATE so the bot publishes them. Safe to run every time.
 */
export async function privatizeUnpublishedAutomated(): Promise<number> {
  const result = await database.query(
    `UPDATE market_proposals SET visibility = 'PRIVATE'
      WHERE origin = 'AUTOMATED' AND status = 'APPROVED' AND visibility = 'PUBLIC'
        AND onchain_market_id IS NULL AND onchain_tx_hash IS NULL AND onchain_manager_address IS NULL`,
  );
  return Number(result.rowCount ?? 0);
}

       AND visibility = 'PUBLIC'
    ON CONFLICT DO NOTHING
  `);
  // Additive lifecycle migration: record each publication attempt before broadcasting.
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_publish_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      manager_address TEXT NOT NULL,
      attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
      status TEXT NOT NULL CHECK (status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED', 'FAILED')),
      transaction_hash TEXT,
      market_id TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address, attempt_number)
    )
  `);
  await database.query(`ALTER TABLE market_publish_attempts DROP CONSTRAINT IF EXISTS market_publish_attempts_chain_id_check`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_publish_attempts_recovery_idx
    ON market_publish_attempts (chain_id, manager_address, status, proposal_id)
    WHERE status IN ('PREPARED', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'PUBLISHED')
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_store_migrations (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function createMarketProposal(
  input: MarketProposalInput,
  walletAddress: string,
  client?: PoolClient,
  reviewPath: "OWNER" | "BOT" = "OWNER",
): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
  (id, question, description, category, sport, "closesAt", "resolvesAt",
   "resolutionRule", "walletAddress", status, review_path)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_APPROVAL', $10)
 RETURNING *`,
    [
  randomUUID(),
  input.question,
  input.description,
  input.category,
  input.sport ?? null,
  input.closesAt,
  input.resolvesAt,
  JSON.stringify(input.resolutionRule),
  walletAddress.toLowerCase(),
  reviewPath,
],
  );

  return mapProposal(result.rows[0]);
}

/** API-ingested markets are private and await approval by one authorized market maker. */
export async function createAutomatedMarketProposal(input: MarketProposalInput, client?: PoolClient): Promise<StoredMarketProposal> {
  const executor = client ?? database;
  const result = await executor.query<MarketProposalRow>(
    `INSERT INTO market_proposals
      (id, question, description, category, sport, "closesAt", "resolvesAt",
       "resolutionRule", "walletAddress", status, origin, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, 'PENDING_APPROVAL', 'AUTOMATED', 'PRIVATE')
     RETURNING *`,
    [randomUUID(), input.question, input.description, input.category, input.sport ?? null,
      input.closesAt, input.resolvesAt, JSON.stringify(input.resolutionRule)],
  );
  return mapProposal(result.rows[0]);
}

/** Approval of an automated API market is owner-only (enforced by the owner-only guard); rejection is open to market makers. */
export async function decideAutomatedMarketProposal(
  id: string,
  decision: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'AUTOMATED'
        AND status = 'PENDING_APPROVAL'
        AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
      RETURNING *`,
    [id, decision],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listAutomatedMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'AUTOMATED' AND visibility = 'PRIVATE' AND ${currentContractCondition("", options)}
      ORDER BY "submittedAt" DESC`,
  );
  return result.rows.map((row) => mapProposal(row));
}

export async function updateOwnedMarketProposal(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND lower("walletAddress") = lower($2)
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * A reviewer sends a pending proposal back to its proposer with a reason. For a paid proposal the
 * fee stays in escrow. The proposer then has a limited time to resubmit (see resubmitProposalAfterChanges).
 */
export async function requestProposalChanges(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'CHANGES_REQUESTED',
            review_note = $2,
            changes_requested_at = NOW(),
            visibility = 'PRIVATE'
      WHERE id = $1
        AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL'
        AND onchain_tx_hash IS NULL
        AND onchain_market_id IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/**
 * The proposer's edit after a change request. It succeeds only for the wallet that submitted the
 * proposal, only while it is waiting for changes, and only inside the allowed time window, so a
 * paid proposal can never be edited after approval or rejection, or after the window has closed.
 */
export async function resubmitProposalAfterChanges(
  id: string,
  walletAddress: string,
  input: MarketProposalInput,
  windowMs: number,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET question = $3,
         description = $4,
         category = $5,
         sport = $6,
         "closesAt" = $7,
         "resolvesAt" = $8,
         "resolutionRule" = $9,
         status = 'PENDING_APPROVAL',
         "submittedAt" = NOW()
     WHERE id = $1
       AND origin = 'MANUAL'
       AND lower("walletAddress") = lower($2)
       AND status = 'CHANGES_REQUESTED'
       AND changes_requested_at > NOW() - ($10::double precision * INTERVAL '1 millisecond')
       AND onchain_tx_hash IS NULL
       AND onchain_market_id IS NULL
     RETURNING *`,
    [
      id,
      walletAddress,
      input.question,
      input.description,
      input.category,
      input.sport ?? null,
      input.closesAt,
      input.resolvesAt,
      JSON.stringify(input.resolutionRule),
      windowMs,
    ],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Attach a reviewer's reason to a rejected proposal (or one waiting for changes). */
export async function setProposalReviewNote(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET review_note = $2
      WHERE id = $1
        AND status IN ('REJECTED', 'CHANGES_REQUESTED')
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Change requests that were not answered within the window. Oldest first, a small batch at a time. */
export async function listExpiredChangeRequests(windowMs: number, limit = 20): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE origin = 'MANUAL'
        AND status = 'CHANGES_REQUESTED'
        AND changes_requested_at <= NOW() - ($1::double precision * INTERVAL '1 millisecond')
      ORDER BY changes_requested_at ASC
      LIMIT $2`,
    [windowMs, Math.max(1, Math.min(100, Math.floor(limit)))],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Close an unanswered change request that has no escrowed fee (a market maker's own proposal). */
export async function closeExpiredChangeRequest(
  id: string,
  note: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED',
            review_note = $2,
            visibility = 'PRIVATE'
      WHERE id = $1
        AND status = 'CHANGES_REQUESTED'
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function listMarketProposals(options: { includeStale?: boolean } = {}): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE origin = 'MANUAL' AND ${currentContractCondition("", options)} ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

/** Approved proposals of either origin, exposed only to the owner for evidence collection. */
export async function listApprovedMarketProposalsForEvidence(): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE status = 'APPROVED' AND ${currentContractCondition()}
      ORDER BY "submittedAt" DESC`,
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function getMarketProposal(
  id: string,
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [id],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Safety ceiling for one read of the published markets. */
export const MAX_PUBLISHED_MARKETS = 5000;

/**
 * Published markets on the current contract that have closed in the last `days` days and have no recorded
 * finalization yet: the ones validators may still need to vote on. The validator page reads only these from
 * the chain instead of scanning every market. Newest closing time first, at most 200.
 */
export async function listMarketsAwaitingResult(options: { days?: number; manager?: string | null } = {}): Promise<Array<{ marketId: string; closesAt: string }>> {
  const days = Math.min(60, Math.max(1, Math.trunc(Number(options.days ?? 14)) || 14));
  // The caller names the contract it reads (the site sends its own), so the market numbers always belong to it.
  const manager = typeof options.manager === "string" && /^0x[0-9a-fA-F]{40}$/.test(options.manager.trim()) ? options.manager.trim().toLowerCase() : null;
  const values: unknown[] = [days];
  if (manager) values.push(manager);
  const contractFilter = manager ? "lower(p.onchain_manager_address) = $2" : currentContractCondition("p");
  const result = await database.query<{ onchain_market_id: string; closesAt: Date | string }>(
    `SELECT p.onchain_market_id, p."closesAt"
     FROM market_proposals p
     WHERE p.status = 'APPROVED'
       AND p.onchain_market_id ~ '^[1-9][0-9]*$'
       AND p.onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND p.onchain_chain_id = ${NETWORK.chainId}
       AND p.visibility = 'PUBLIC'
       AND ${contractFilter}
       AND p."closesAt" <= NOW()
       AND p."closesAt" > NOW() - make_interval(days => $1)
       AND NOT EXISTS (
         SELECT 1 FROM market_lifecycle_transactions t
         WHERE t.chain_id = ${NETWORK.chainId}
           AND t.manager_address = lower(p.onchain_manager_address)
           AND t.market_id = p.onchain_market_id
           AND t.transaction_type = 'FINALIZATION'
       )
     ORDER BY p."closesAt" DESC
     LIMIT 200`,
    values,
  );
  return result.rows.map((row) => ({
    marketId: String(row.onchain_market_id),
    closesAt: new Date(row.closesAt).toISOString(),
  }));
}

export async function listPublishedMarkets(options: { limit?: number; category?: string } = {}): Promise<
  StoredMarketProposal[]
> {
  const filters = [
    "status = 'APPROVED'",
    "onchain_market_id ~ '^[1-9][0-9]*$'",
    "onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'",
    "onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'",
    `onchain_chain_id = ${NETWORK.chainId}`,
    "visibility = 'PUBLIC'",
    currentContractCondition("", { includeStale: true }),
  ];
  const values: unknown[] = [];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(category) = ${parameter} OR LOWER(category) = 'crypto' OR LOWER(category) = 'digital assets')`
      : `LOWER(category) = ${parameter}`);
  }

  // Always bounded. Callers ask for what they need: the developer API pages 100 at a time, the
  // website's list and the workers read every published market (up to a high safety ceiling).
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested)))
    : 100;
  values.push(limit);
  const limitClause = `LIMIT $${values.length}`;

  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE ${filters.join("\n       AND ")}
     ORDER BY "submittedAt" DESC
     ${limitClause}`,
    values,
  );

  // Public listings never carry a reviewer's private note.
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch one already-published market without loading the complete public catalogue. */
export async function getPublishedMarketByOnchainId(marketId: string): Promise<
  StoredMarketProposal | undefined
> {
  // Market numbers restart on each new contract, so only the current contract's market with this number is returned.
  const scope = managerScope(undefined, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE status = 'APPROVED'
       AND onchain_market_id = $1
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_chain_id = ${NETWORK.chainId}
       AND visibility = 'PUBLIC'${scope.sql}
     ORDER BY "submittedAt" DESC
     LIMIT 1`,
    [marketId, ...scope.values],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}

export async function recordOnchainPublication(input: {
  id: string;
  marketId: string;
  txHash: string;
  managerAddress: string;
  chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const existing = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (!existing.rows[0]) return undefined;
  const row = existing.rows[0] as MarketProposalRow & {
    onchain_tx_hash?: string | null;
    onchain_market_id?: string | null;
  };
  if (row.onchain_tx_hash) {
    if (row.onchain_tx_hash.toLowerCase() === input.txHash.toLowerCase() &&
        row.onchain_market_id === input.marketId) {
      return mapProposal(row);
    }
    throw new Error("Proposal already has a recorded on-chain publication.");
  }

  let result;
  try {
    result = await database.query<MarketProposalRow>(
      `UPDATE market_proposals
       SET onchain_market_id = $2,
           onchain_tx_hash = $3,
           onchain_manager_address = $4,
           onchain_chain_id = $5,
           visibility = CASE WHEN status = 'APPROVED' AND $5 = ${NETWORK.chainId} THEN 'PUBLIC' ELSE 'PRIVATE' END
       WHERE id = $1 AND status = 'APPROVED' AND onchain_tx_hash IS NULL
       RETURNING *`,
      [input.id, input.marketId, input.txHash.toLowerCase(), input.managerAddress.toLowerCase(), input.chainId],
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal.");
    }
    throw error;
  }
  if (result.rows[0]) return mapProposal(result.rows[0]);

  const latest = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals WHERE id = $1`,
    [input.id],
  );
  if (latest.rows[0]) {
    const latestRow = latest.rows[0] as MarketProposalRow & { onchain_tx_hash?: string | null; onchain_market_id?: string | null };
    if (latestRow.onchain_tx_hash?.toLowerCase() === input.txHash.toLowerCase() &&
        latestRow.onchain_market_id === input.marketId) return mapProposal(latestRow);
    if (latestRow.onchain_tx_hash) throw new Error("Proposal already has a recorded on-chain publication.");
  }
  return undefined;
}

export async function listMarketProposalsByWallet(
  walletAddress: string,
): Promise<StoredMarketProposal[]> {
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
     WHERE "walletAddress" = $1
     ORDER BY "submittedAt" DESC`,
    [walletAddress.toLowerCase()],
  );

  return result.rows.map((row) => mapProposal(row));
}

export async function updateMarketProposalStatus(
  id: string,
  status: "APPROVED" | "REJECTED",
): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
     SET status = $2,
         visibility = 'PRIVATE'
     WHERE id = $1
       AND status = 'PENDING_APPROVAL'
       AND ($2 <> 'APPROVED' OR "closesAt" > NOW())
     RETURNING *`,
    [id, status],
  );

  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}


export type MarketPublicationAttemptStatus =
  | "PREPARED"
  | "SUBMITTED"
  | "RECONCILIATION_REQUIRED"
  | "PUBLISHED"
  | "FAILED";

export type MarketPublicationAttempt = {
  id: number;
  proposalId: string;
  chainId: number;
  managerAddress: string;
  attemptNumber: number;
  status: MarketPublicationAttemptStatus;
  transactionHash: string | null;
  marketId: string | null;
  failureReason: string | null;
};

type MarketPublicationAttemptRow = {
  id: number;
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  attempt_number: number;
  status: MarketPublicationAttemptStatus;
  transaction_hash: string | null;
  market_id: string | null;
  failure_reason: string | null;
};

function mapPublicationAttempt(row: MarketPublicationAttemptRow): MarketPublicationAttempt {
  return {
    id: Number(row.id),
    proposalId: row.proposal_id,
    chainId: Number(row.chain_id),
    managerAddress: row.manager_address,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    transactionHash: row.transaction_hash,
    marketId: row.market_id,
    failureReason: row.failure_reason,
  };
}

/** One-time compatibility migration: legacy approved proposals may have been broadcast before attempts were tracked. */
export async function seedLegacyMarketPublicationAttempts(input: {
  chainId: number;
  managerAddress: string;
}): Promise<number> {
  if (input.chainId !== 42421) throw new Error("Legacy publication reconciliation is restricted to Enugu testnet (42421).");
  const client = await database.connect();
  const migrationKey = `legacy_market_publication_attempts_${input.chainId}_${input.managerAddress.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const seeded = await client.query(
      `INSERT INTO market_publish_attempts
        (proposal_id, chain_id, manager_address, attempt_number, status, failure_reason)
       SELECT id, $1, lower($2), 1, 'RECONCILIATION_REQUIRED',
              'Legacy proposal: verify prior on-chain publication before retrying.'
         FROM market_proposals
        WHERE status = 'APPROVED'
          AND onchain_tx_hash IS NULL
          AND onchain_market_id IS NULL
       ON CONFLICT (proposal_id, chain_id, manager_address, attempt_number) DO NOTHING
       RETURNING id`,
      [input.chainId, input.managerAddress],
    );
    await client.query("COMMIT");
    return seeded.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired testnet V3 manager: the only contract that had markets broadcast before attempts were tracked. */
export const LEGACY_V3_MANAGER_ADDRESS = "0x1cdc838bff36b3af7b4af0243bc01f3c3ae319d3";
export const LEGACY_SEED_REASON = "Legacy proposal: verify prior on-chain publication before retrying.";
export const DROPPED_BACKLOG_REASON = "Set aside: marked by the retired V3 safety step for a newer contract; never sent on-chain.";

/**
 * One-time repair (owner's decision, 2 Dec 2026). When testnet moved to Markets V5, the V3-only legacy seeding also ran
 * for the V5 address and marked every approved-but-unpublished proposal "verify before retrying", so none could be
 * published. Nothing was ever sent to V5 for them. Generated (AUTOMATED) proposals in that backlog are set aside
 * (REJECTED, private) and never published; a person's proposal keeps its approval and is simply retried. Their seeded
 * attempts are closed as FAILED. Never touches the V3 address, and runs once per chain and manager.
 */
export async function dropWronglySeededBacklog(input: { chainId: number; managerAddress: string }): Promise<{ dropped: number; retried: number }> {
  const manager = input.managerAddress.toLowerCase();
  if (manager === LEGACY_V3_MANAGER_ADDRESS) return { dropped: 0, retried: 0 };
  const client = await database.connect();
  const migrationKey = `drop_wrongly_seeded_backlog_${input.chainId}_${manager}`;
  try {
    await client.query("BEGIN");
    const migration = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (migration.rows.length === 0) {
      await client.query("COMMIT");
      return { dropped: 0, retried: 0 };
    }
    const closed = await client.query(
      `UPDATE market_publish_attempts SET status = 'FAILED', failure_reason = $4, updated_at = NOW()
        WHERE chain_id = $1 AND manager_address = $2 AND status = 'RECONCILIATION_REQUIRED'
          AND transaction_hash IS NULL AND failure_reason = $3
        RETURNING proposal_id`,
      [input.chainId, manager, LEGACY_SEED_REASON, DROPPED_BACKLOG_REASON],
    );
    const ids = closed.rows.map((row: { proposal_id: string }) => row.proposal_id);
    const dropped = ids.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals SET status = 'REJECTED', visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND origin = 'AUTOMATED' AND status = 'APPROVED'
          AND onchain_tx_hash IS NULL AND onchain_market_id IS NULL`,
      [ids],
    );
    await client.query("COMMIT");
    const droppedCount = Number(dropped.rowCount ?? 0);
    return { dropped: droppedCount, retried: ids.length - droppedCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getLatestMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt | undefined> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `SELECT id, proposal_id, chain_id, manager_address, attempt_number, status,
            transaction_hash, market_id, failure_reason
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
      ORDER BY attempt_number DESC LIMIT 1`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  return result.rows[0] ? mapPublicationAttempt(result.rows[0]) : undefined;
}

/** Create a durable PREPARED record before the wallet client can broadcast a transaction. */
export async function createMarketPublicationAttempt(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
}): Promise<MarketPublicationAttempt> {
  const result = await database.query<MarketPublicationAttemptRow>(
    `INSERT INTO market_publish_attempts
       (proposal_id, chain_id, manager_address, attempt_number, status)
     SELECT $1, $2, lower($3), COALESCE(MAX(attempt_number), 0) + 1, 'PREPARED'
       FROM market_publish_attempts
      WHERE proposal_id = $1 AND chain_id = $2 AND manager_address = lower($3)
     RETURNING id, proposal_id, chain_id, manager_address, attempt_number, status,
               transaction_hash, market_id, failure_reason`,
    [input.proposalId, input.chainId, input.managerAddress],
  );
  if (!result.rows[0]) throw new Error(`Unable to create publication attempt for proposal ${input.proposalId}.`);
  return mapPublicationAttempt(result.rows[0]);
}

export async function updateMarketPublicationAttempt(input: {
  id: number;
  status: MarketPublicationAttemptStatus;
  transactionHash?: string | null;
  marketId?: string | null;
  failureReason?: string | null;
}): Promise<void> {
  const result = await database.query(
    `UPDATE market_publish_attempts
        SET status = $2,
            transaction_hash = COALESCE($3, transaction_hash),
            market_id = COALESCE($4, market_id),
            failure_reason = $5,
            updated_at = NOW()
      WHERE id = $1`,
    [input.id, input.status, input.transactionHash ?? null, input.marketId ?? null, input.failureReason ?? null],
  );
  if (result.rowCount === 0) throw new Error(`Publication attempt ${input.id} was not found while updating its state.`);
}


// ------------------------------------------------------------------ Regional creator proposals (bot review)

/** Regional creator proposals the bot has not pre-checked yet, oldest first. */
export async function listBotReviewProposals(limit = 50): Promise<StoredMarketProposal[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await database.query<MarketProposalRow>(
    `SELECT * FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND origin = 'MANUAL' AND bot_checked_at IS NULL
      ORDER BY "submittedAt" ASC LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => mapProposal(row));
}

/** Pending bot-review proposals from one wallet, for the per-wallet limit. */
export async function countPendingBotReviewProposals(walletAddress: string): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM market_proposals
      WHERE review_path = 'BOT' AND status = 'PENDING_APPROVAL' AND lower("walletAddress") = lower($1)`,
    [walletAddress],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** True when another live proposal (waiting or approved, not yet closed) already asks the same question. */
export async function hasOpenProposalWithQuestion(question: string, excludeId: string): Promise<boolean> {
  const result = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM market_proposals
        WHERE id <> $2
          AND lower(btrim(question)) = lower(btrim($1))
          AND status IN ('PENDING_APPROVAL', 'APPROVED')
          AND "closesAt" > NOW()
     ) AS exists`,
    [question, excludeId],
  );
  return Boolean(result.rows[0]?.exists);
}

/**
 * The bot's pre-check passed: the proposal stays PENDING_APPROVAL and now waits for the owner wallet. The bot never
 * approves. Only a proposal still waiting for its check changes, so an owner decision is never overwritten.
 */
export async function markBotCheckPassed(id: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** The bot's pre-check failed: rejected with the reason, which the creator sees. */
export async function rejectBotReviewProposal(id: string, note: string): Promise<StoredMarketProposal | undefined> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals
        SET status = 'REJECTED', visibility = 'PRIVATE', review_note = $2, bot_checked_at = NOW()
      WHERE id = $1 AND review_path = 'BOT' AND origin = 'MANUAL'
        AND status = 'PENDING_APPROVAL' AND bot_checked_at IS NULL
      RETURNING *`,
    [id, note],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** At most this many headline markets at once; pinning another unpins the oldest. */
export const MAX_HEADLINE_MARKETS = 5;

/**
 * The owner pins or unpins a published, still-open market as a headline. Pinning a sixth unpins the oldest one, so the
 * top of the Markets page never holds more than MAX_HEADLINE_MARKETS. Returns the market's new state, or null.
 */
export async function setHeadlineMarket(proposalId: string, pinned: boolean): Promise<StoredMarketProposal | null> {
  const result = await database.query<MarketProposalRow>(
    `UPDATE market_proposals SET headline_at = ${pinned ? "NOW()" : "NULL"}
      WHERE id = $1 AND status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_market_id IS NOT NULL
        AND ($2::boolean = false OR "closesAt" > NOW())
      RETURNING *`,
    [proposalId, pinned],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (pinned) {
    await database.query(
      `UPDATE market_proposals SET headline_at = NULL
        WHERE headline_at IS NOT NULL AND id NOT IN (
          SELECT id FROM market_proposals WHERE headline_at IS NOT NULL ORDER BY headline_at DESC LIMIT ${MAX_HEADLINE_MARKETS}
        )`,
    );
  }
  return mapProposal(row, { includeReview: false });
}

/**
 * One-time move (owner's decision, 7 Dec 2026, testnet switch to Asset Oracle Test USDC). Open markets published on an
 * older markets contract that nobody has staked in are cleared of their old on-chain record, so the bot publishes
 * them again, with the same question and times, on the current contract. A market with any stake is never moved.
 * Only approved, public markets closing more than 2 hours from now are moved. Runs once per chain and manager.
 */
export async function moveUnstakedOpenMarkets(input: {
  chainId: number;
  managerAddress: string;
  hasStakes: (oldManager: string, marketId: string) => Promise<boolean>;
}): Promise<{ moved: number; kept: number }> {
  const manager = input.managerAddress.toLowerCase();
  const migrationKey = `move_unstaked_open_markets_${input.chainId}_${manager}`;
  const done = await database.query("SELECT 1 FROM market_store_migrations WHERE migration_key = $1", [migrationKey]);
  if (done.rows.length > 0) return { moved: 0, kept: 0 };
  const candidates = await database.query<{ id: string; onchain_manager_address: string; onchain_market_id: string }>(
    `SELECT id, onchain_manager_address, onchain_market_id::text FROM market_proposals
      WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND onchain_chain_id = $1
        AND onchain_market_id IS NOT NULL AND onchain_manager_address IS NOT NULL
        AND lower(onchain_manager_address) <> $2
        AND "closesAt" > NOW() + INTERVAL '2 hours'`,
    [input.chainId, manager],
  );
  const movable: string[] = [];
  let kept = 0;
  for (const row of candidates.rows) {
    // Any doubt (a failed read) keeps the market where it is.
    const staked = await input.hasStakes(row.onchain_manager_address, row.onchain_market_id).catch(() => true);
    if (staked) kept += 1; else movable.push(row.id);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(
      "INSERT INTO market_store_migrations (migration_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING migration_key",
      [migrationKey],
    );
    if (claimed.rows.length === 0) {
      await client.query("ROLLBACK");
      return { moved: 0, kept: 0 };
    }
    const moved = movable.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE market_proposals
          SET onchain_market_id = NULL, onchain_tx_hash = NULL, onchain_manager_address = NULL, onchain_chain_id = NULL,
              visibility = 'PRIVATE'
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED' AND lower(onchain_manager_address) <> $2`,
      [movable, manager],
    );
    await client.query("COMMIT");
    return { moved: Number(moved.rowCount ?? 0), kept };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair (7 Dec 2026): the first market move kept those markets PUBLIC, but the bot only publishes generated markets
 * that are still PRIVATE (publishing makes them public), so none were published. Approved generated markets that were
 * never published on any contract go back to PRIVATE so the bot publishes them. Safe to run every time.
 */
export async function privatizeUnpublishedAutomated(): Promise<number> {
  const result = await database.query(
    `UPDATE market_proposals SET visibility = 'PRIVATE'
      WHERE origin = 'AUTOMATED' AND status = 'APPROVED' AND visibility = 'PUBLIC'
        AND onchain_market_id IS NULL AND onchain_tx_hash IS NULL AND onchain_manager_address IS NULL`,
  );
  return Number(result.rowCount ?? 0);
}


/** Resolve a manager only from the server-side allowlisted chain registry. */
function configuredMarketManager(chainId: number, requested?: string | null): string | null {
  const chain = getEvmChain(chainId);
  if (!chain) throw new Error(`Unsupported or disabled EVM chainId ${chainId}.`);
  const configured = chain.contracts.marketManager
    ?? (chainId === NETWORK.chainId ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS as `0x${string}` | undefined : undefined);
  if (requested && !/^0x[0-9a-fA-F]{40}$/.test(requested.trim())) throw new Error("Invalid market manager address.");
  if (configured && requested && configured.toLowerCase() !== requested.trim().toLowerCase()) {
    throw new Error(`Market manager does not match the configured contract for chainId ${chainId}.`);
  }
  return (configured ?? requested ?? null)?.toLowerCase() ?? null;
}

/** Persist a verified publication for a specific chain without occupying another chain's market slot. */
export async function recordChainOnchainPublication(input: {
  id: string; marketId: string; txHash: string; managerAddress: string; chainId: number;
}): Promise<StoredMarketProposal | undefined> {
  const manager = configuredMarketManager(input.chainId, input.managerAddress);
  if (!manager) throw new Error(`No market manager is configured for chainId ${input.chainId}.`);
  if (!/^[1-9][0-9]*$/.test(input.marketId)) throw new Error("Invalid on-chain market ID.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.txHash)) throw new Error("Invalid publication transaction hash.");
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const proposal = await client.query<MarketProposalRow>(
      `SELECT * FROM market_proposals WHERE id = $1 FOR UPDATE`, [input.id],
    );
    if (!proposal.rows[0] || proposal.rows[0].status !== "APPROVED") {
      await client.query("ROLLBACK");
      return undefined;
    }
    const existing = await client.query<{ market_id: string; transaction_hash: string }>(
      `SELECT market_id, transaction_hash FROM market_chain_publications
        WHERE proposal_id = $1 AND chain_id = $2 AND lower(manager_address) = $3 FOR UPDATE`,
      [input.id, input.chainId, manager],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].market_id !== input.marketId || existing.rows[0].transaction_hash.toLowerCase() !== input.txHash.toLowerCase()) {
        throw new Error("Proposal already has a different publication recorded for this chain and manager.");
      }
    } else {
      await client.query(
        `INSERT INTO market_chain_publications
          (proposal_id, chain_id, manager_address, market_id, transaction_hash, visibility)
         VALUES ($1, $2, $3, $4, $5, 'PUBLIC')`,
        [input.id, input.chainId, manager, input.marketId, input.txHash.toLowerCase()],
      );
    }
    // Keep the legacy fields populated for existing Asset Chain integrations during migration.
    if (input.chainId === NETWORK.chainId) {
      await client.query(
        `UPDATE market_proposals
            SET onchain_market_id = COALESCE(onchain_market_id, $2),
                onchain_tx_hash = COALESCE(onchain_tx_hash, $3),
                onchain_manager_address = COALESCE(onchain_manager_address, $4),
                onchain_chain_id = COALESCE(onchain_chain_id, $5), visibility = 'PUBLIC'
          WHERE id = $1`,
        [input.id, input.marketId, input.txHash.toLowerCase(), manager, input.chainId],
      );
    }
    const stored = await client.query<MarketProposalRow>(
      `SELECT p.*, cp.market_id AS onchain_market_id, cp.transaction_hash AS onchain_tx_hash,
              cp.manager_address AS onchain_manager_address, cp.chain_id AS onchain_chain_id,
              cp.visibility AS visibility
         FROM market_proposals p JOIN market_chain_publications cp ON cp.proposal_id = p.id
        WHERE p.id = $1 AND cp.chain_id = $2 AND lower(cp.manager_address) = $3`,
      [input.id, input.chainId, manager],
    );
    await client.query("COMMIT");
    return stored.rows[0] ? mapProposal(stored.rows[0]) : undefined;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "23505") {
      throw new Error("On-chain market or transaction is already recorded for another proposal on this chain.");
    }
    throw error;
  } finally {
    client.release();
  }
}

/** Chain-scoped public market listing. Manager scope is resolved from server configuration, never a client RPC URL. */
export async function listPublishedMarketsForChain(options: { chainId: number; limit?: number; category?: string; managerAddress?: string | null }): Promise<StoredMarketProposal[]> {
  const manager = configuredMarketManager(options.chainId, options.managerAddress);
  if (!manager) return [];
  const values: unknown[] = [options.chainId, manager];
  const filters = ["p.status = 'APPROVED'", "cp.visibility = 'PUBLIC'", "cp.chain_id = $1", "lower(cp.manager_address) = $2"];
  const category = options.category?.trim().toLowerCase();
  if (category) {
    values.push(category);
    const parameter = `$${values.length}`;
    filters.push(category === "digital assets" || category === "crypto"
      ? `(LOWER(p.category) = ${parameter} OR LOWER(p.category) IN ('crypto', 'digital assets'))`
      : `LOWER(p.category) = ${parameter}`);
  }
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested) ? Math.min(MAX_PUBLISHED_MARKETS, Math.max(1, Math.trunc(requested))) : 100;
  values.push(limit);
  const result = await database.query<MarketProposalRow>(
    `SELECT p.*, cp.market_id AS onchain_market_id, cp.transaction_hash AS onchain_tx_hash,
            cp.manager_address AS onchain_manager_address, cp.chain_id AS onchain_chain_id,
            cp.visibility AS visibility
       FROM market_chain_publications cp JOIN market_proposals p ON p.id = cp.proposal_id
      WHERE ${filters.join("\\n        AND ")} ORDER BY cp.published_at DESC LIMIT $${values.length}`,
    values,
  );
  return result.rows.map((row) => mapProposal(row, { includeReview: false }));
}

/** Fetch a published market by its chain-local ID and configured manager. */
export async function getPublishedMarketByOnchainIdForChain(marketId: string, options: { chainId: number; managerAddress?: string | null }): Promise<StoredMarketProposal | undefined> {
  const manager = configuredMarketManager(options.chainId, options.managerAddress);
  if (!manager) return undefined;
  const result = await database.query<MarketProposalRow>(
    `SELECT p.*, cp.market_id AS onchain_market_id, cp.transaction_hash AS onchain_tx_hash,
            cp.manager_address AS onchain_manager_address, cp.chain_id AS onchain_chain_id,
            cp.visibility AS visibility
       FROM market_chain_publications cp JOIN market_proposals p ON p.id = cp.proposal_id
      WHERE p.status = 'APPROVED' AND cp.market_id = $1 AND cp.chain_id = $2
        AND lower(cp.manager_address) = $3 AND cp.visibility = 'PUBLIC'
      ORDER BY cp.published_at DESC LIMIT 1`,
    [marketId, options.chainId, manager],
  );
  return result.rows[0] ? mapProposal(result.rows[0], { includeReview: false }) : undefined;
}
