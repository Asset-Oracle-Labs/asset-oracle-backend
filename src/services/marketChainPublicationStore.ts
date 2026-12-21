import { database } from "../config/database.js";
import { queryWithFingerprintCache } from "./fingerprintCache.js";
import { NETWORK } from "../config/network.js";
import { getDefaultEvmChain, getEvmChain } from "../config/chainRegistry.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";

export type ChainMarketPublication = {
  proposal_id: string;
  chain_id: number;
  manager_address: string;
  market_id: string;
  transaction_hash: string;
  visibility: "PRIVATE" | "PUBLIC";
  published_at: Date | string;
};

function configuredManager(chainId: number, requested?: string): string {
  const chain = getEvmChain(chainId);
  if (!chain || chain.environment !== "mainnet") throw new Error(`Unsupported, disabled, or non-mainnet EVM chainId ${chainId}.`);
  const configured = chain.contracts.marketManager
    ?? (chainId === NETWORK.chainId ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS : undefined);
  if (!configured) throw new Error(`No market manager is configured for chainId ${chainId}.`);
  if (requested && requested.toLowerCase() !== configured.toLowerCase()) {
    throw new Error(`Market manager does not match the configured contract for chainId ${chainId}.`);
  }
  return configured.toLowerCase();
}

/** Additive schema migration. Existing verified publications are copied without changing proposal rows. */
export async function initializeMarketChainPublicationStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_chain_publications (
      id BIGSERIAL PRIMARY KEY,
      proposal_id UUID NOT NULL REFERENCES market_proposals(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL CHECK (chain_id > 0),
      manager_address TEXT NOT NULL CHECK (manager_address ~ '^0x[0-9a-fA-F]{40}$'),
      market_id TEXT NOT NULL CHECK (market_id ~ '^[1-9][0-9]*$'),
      transaction_hash TEXT NOT NULL CHECK (transaction_hash ~ '^0x[0-9a-fA-F]{64}$'),
      visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'PUBLIC')),
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (proposal_id, chain_id, manager_address),
      UNIQUE (chain_id, manager_address, market_id),
      UNIQUE (chain_id, transaction_hash)
    )
  `);
  await database.query(`
    INSERT INTO market_chain_publications
      (proposal_id, chain_id, manager_address, market_id, transaction_hash, visibility)
    SELECT id, onchain_chain_id, lower(onchain_manager_address), onchain_market_id,
           lower(onchain_tx_hash), 'PUBLIC'
      FROM market_proposals
     WHERE onchain_chain_id IS NOT NULL
       AND onchain_manager_address ~ '^0x[0-9a-fA-F]{40}$'
       AND onchain_market_id ~ '^[1-9][0-9]*$'
       AND onchain_tx_hash ~ '^0x[0-9a-fA-F]{64}$'
       AND visibility = 'PUBLIC'
    ON CONFLICT DO NOTHING
  `);
}

/** Record only after the caller has independently verified the receipt and MarketCreated event. */
export async function recordMarketChainPublication(input: {
  proposalId: string;
  chainId: number;
  managerAddress: string;
  marketId: string;
  transactionHash: string;
}): Promise<ChainMarketPublication | undefined> {
  const manager = configuredManager(input.chainId, input.managerAddress);
  if (!/^[1-9][0-9]*$/.test(input.marketId)) throw new Error("Invalid on-chain market ID.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.transactionHash)) throw new Error("Invalid publication transaction hash.");

  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const proposal = await client.query<{ status: string }>(
      "SELECT status FROM market_proposals WHERE id = $1 FOR UPDATE", [input.proposalId],
    );
    if (!proposal.rows[0] || proposal.rows[0].status !== "APPROVED") {
      await client.query("ROLLBACK");
      return undefined;
    }

    const existing = await client.query<ChainMarketPublication>(
      `SELECT proposal_id, chain_id, manager_address, market_id, transaction_hash, visibility, published_at
         FROM market_chain_publications
        WHERE proposal_id = $1 AND chain_id = $2 AND lower(manager_address) = $3
        FOR UPDATE`,
      [input.proposalId, input.chainId, manager],
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (row.market_id !== input.marketId || row.transaction_hash.toLowerCase() !== input.transactionHash.toLowerCase()) {
        throw new Error("A different publication is already recorded for this proposal, chain and manager.");
      }
      await client.query("COMMIT");
      return row;
    }

    const inserted = await client.query<ChainMarketPublication>(
      `INSERT INTO market_chain_publications
        (proposal_id, chain_id, manager_address, market_id, transaction_hash, visibility)
       VALUES ($1, $2, $3, $4, $5, 'PUBLIC')
       RETURNING proposal_id, chain_id, manager_address, market_id, transaction_hash, visibility, published_at`,
      [input.proposalId, input.chainId, manager, input.marketId, input.transactionHash.toLowerCase()],
    );

    // Maintain the legacy single-chain columns for the default chain's consumers only. A BNB or Base lifecycle job
    // runs with NETWORK set to its own chain, so compare with the registry's default chain, never with NETWORK.
    if (input.chainId === getDefaultEvmChain().chainId) {
      await client.query(
        `UPDATE market_proposals
            SET onchain_market_id = COALESCE(onchain_market_id, $2),
                onchain_tx_hash = COALESCE(onchain_tx_hash, $3),
                onchain_manager_address = COALESCE(onchain_manager_address, $4),
                onchain_chain_id = COALESCE(onchain_chain_id, $5),
                visibility = 'PUBLIC'
          WHERE id = $1`,
        [input.proposalId, input.marketId, input.transactionHash.toLowerCase(), manager, input.chainId],
      );
    }
    await client.query("COMMIT");
    return inserted.rows[0];
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "23505") {
      throw new Error("This market ID or transaction is already recorded for another proposal on this chain.");
    }
    throw error;
  } finally {
    client.release();
  }
}

/** Chain-scoped published market rows; market IDs are never resolved across chains. */
export async function listMarketChainPublications(input: {
  chainId: number; managerAddress?: string; limit?: number; category?: string;
}): Promise<Array<Record<string, unknown>>> {
  const manager = configuredManager(input.chainId, input.managerAddress);
  const limit = Math.min(5000, Math.max(1, Math.trunc(Number(input.limit ?? 100)) || 100));
  const values: unknown[] = [input.chainId, manager];
  const category = input.category?.trim().toLowerCase();
  const categoryFilter = category
    ? (category === "crypto" || category === "digital assets"
      ? "(LOWER(p.category) = $3 OR LOWER(p.category) = 'crypto' OR LOWER(p.category) = 'digital assets')"
      : "LOWER(p.category) = $3")
    : "";
  if (category) values.push(category);
  values.push(limit);
  // Read by the site and the bots many times an hour: the rows travel only when they changed (see fingerprintCache.ts).
  return queryWithFingerprintCache(
    database,
    `SELECT p.*, cp.market_id AS onchain_market_id, cp.transaction_hash AS onchain_tx_hash,
            cp.manager_address AS onchain_manager_address, cp.chain_id AS onchain_chain_id,
            cp.visibility AS visibility, cp.published_at
       FROM market_chain_publications cp
       JOIN market_proposals p ON p.id = cp.proposal_id
      WHERE cp.chain_id = $1 AND lower(cp.manager_address) = $2
        AND cp.visibility = 'PUBLIC' AND p.status = 'APPROVED'
        ${categoryFilter ? `AND ${categoryFilter}` : ""}
      ORDER BY cp.published_at DESC
      LIMIT $${values.length}`,
    values,
  );
}

export async function getMarketChainPublication(input: {
  chainId: number; managerAddress?: string; marketId: string;
}): Promise<Record<string, unknown> | undefined> {
  const manager = configuredManager(input.chainId, input.managerAddress);
  const result = await database.query(
    `SELECT p.*, cp.market_id AS onchain_market_id, cp.transaction_hash AS onchain_tx_hash,
            cp.manager_address AS onchain_manager_address, cp.chain_id AS onchain_chain_id,
            cp.visibility AS visibility, cp.published_at
       FROM market_chain_publications cp
       JOIN market_proposals p ON p.id = cp.proposal_id
      WHERE cp.chain_id = $1 AND lower(cp.manager_address) = $2
        AND cp.market_id = $3 AND cp.visibility = 'PUBLIC' AND p.status = 'APPROVED'
      LIMIT 1`,
    [input.chainId, manager, input.marketId],
  );
  return result.rows[0] as Record<string, unknown> | undefined;
}

/** Proposal IDs already published on one chain's market manager (the lifecycle worker's per-chain queue). */
export async function listChainPublishedProposalIds(chainId: number, managerAddress: string): Promise<Set<string>> {
  const result = await database.query<{ proposal_id: string }>(
    "SELECT proposal_id::text AS proposal_id FROM market_chain_publications WHERE chain_id = $1 AND lower(manager_address) = lower($2)",
    [chainId, managerAddress],
  );
  return new Set(result.rows.map((row) => row.proposal_id));
}
