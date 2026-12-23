import { database } from "../config/database.js";
import { initializeMarketEvidenceStore } from "./marketEvidenceStore.js";
import { evidenceWindowEndsAt } from "../workers/marketEvidencePolicy.js";
import { currentContractCondition } from "./currentContract.js";
import { VALIDATOR_DECIDED_SQL_LIST } from "./validatorDecided.js";
import { readManyPools, type MarketPools } from "./crowdOdds.js";

let columnReady: Promise<void> | null = null;

/** Adds the "why did the last attempt fail" column the first time it is needed. Safe to run any number of times. */
export function ensureAttemptColumns(): Promise<void> {
  columnReady ??= initializeMarketEvidenceStore()
    .then(() => database.query(`ALTER TABLE market_data_collection_state ADD COLUMN IF NOT EXISTS last_error TEXT`))
    .then(() => undefined)
    .catch((error) => {
      columnReady = null;
      throw error;
    });
  return columnReady;
}

/** A short, safe reason: no links (they can carry keys) and no long provider text. */
export function safeReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unknown error";
  return raw.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 160) || "Provider returned no usable result.";
}

export async function recordAttemptFailure(proposalId: string, provider: string, reason: string): Promise<void> {
  await ensureAttemptColumns();
  await database.query(
    `UPDATE market_data_collection_state SET last_error = $3 WHERE proposal_id = $1 AND provider = $2`,
    [proposalId, provider, reason],
  );
}

export async function clearAttemptFailure(proposalId: string, provider: string): Promise<void> {
  await ensureAttemptColumns();
  await database.query(
    `UPDATE market_data_collection_state SET last_error = NULL WHERE proposal_id = $1 AND provider = $2`,
    [proposalId, provider],
  );
}

export type EvidenceStatus = {
  proposalId: string;
  hasEvidence: boolean;
  lastAttemptedAt: string | null;
  lastError: string | null;
  windowEndsAt: string;
  /**
   * The market is already settled, refunded or cancelled on chain, so there is nothing left to collect, even with no
   * evidence stored (for example one the validators decided by hand). False when the chain could not be read.
   */
  finishedOnChain: boolean;
};

/** Contract statuses SETTLED, REFUNDABLE and CANCELLED: the market needs no evidence any more. */
const FINISHED_STATUSES: ReadonlySet<number> = new Set([3, 4, 5]);

/** Pure: whether a market's on-chain state says it is finished. */
export function isFinishedOnChain(pools: Pick<MarketPools, "status"> | null | undefined): boolean {
  return !!pools && FINISHED_STATUSES.has(pools.status);
}

type ChainRef = { key: string; chainId: number; manager: `0x${string}`; marketId: string };

/** Reads the on-chain status of the given markets; a market whose read fails is left out (not finished). */
async function finishedMarkets(refs: ChainRef[]): Promise<Set<string>> {
  const groups = new Map<string, ChainRef[]>();
  for (const ref of refs) groups.set(`${ref.chainId}:${ref.manager}`, [...(groups.get(`${ref.chainId}:${ref.manager}`) ?? []), ref]);
  const out = new Set<string>();
  for (const items of groups.values()) {
    try {
      const pools = await readManyPools(items[0].manager, items.map((item) => item.marketId), 6, items[0].chainId);
      for (const item of items) if (isFinishedOnChain(pools.get(item.marketId))) out.add(item.key);
    } catch (error) {
      console.warn("Could not read market statuses for the evidence screen:", error instanceof Error ? error.message : "unknown error");
    }
  }
  return out;
}

/** Where every recent provider-backed market stands, for the owner's screen. */
export async function listEvidenceStatuses(): Promise<EvidenceStatus[]> {
  await ensureAttemptColumns();
  const result = await database.query(
    `SELECT p.id, p.category, p."resolvesAt", p."resolutionRule",
            p.onchain_market_id, p.onchain_manager_address, p.onchain_chain_id,
            s.last_attempted_at, s.last_error,
            (SELECT COUNT(*) FROM market_data_evidence e WHERE e.proposal_id = p.id)::int AS evidence_count
       FROM market_proposals p
       LEFT JOIN market_data_collection_state s
         ON s.proposal_id = p.id AND s.provider = lower(p."resolutionRule"->>'sourceId')
      WHERE p.status = 'APPROVED'
        AND ${currentContractCondition("p")}
        AND lower(p."resolutionRule"->>'sourceId') NOT IN ${VALIDATOR_DECIDED_SQL_LIST}
        AND p."resolvesAt" > NOW() - INTERVAL '7 days'
      ORDER BY p."resolvesAt" ASC
      LIMIT 300`,
  );
  const now = Date.now();
  const rows = result.rows.map((row) => {
    const rule = typeof row.resolutionRule === "string" ? JSON.parse(row.resolutionRule) : row.resolutionRule;
    const windowEnd = evidenceWindowEndsAt({
      status: "APPROVED",
      category: row.category as string,
      resolvesAt: new Date(row.resolvesAt).toISOString(),
      resolutionRule: rule,
    });
    return { row, windowEnd };
  });
  // Only markets that would show as "Needs you" (no evidence, bot's time over) are checked on chain.
  const refs: ChainRef[] = [];
  for (const { row, windowEnd } of rows) {
    const marketId = String(row.onchain_market_id ?? "").trim();
    const manager = String(row.onchain_manager_address ?? "").trim().toLowerCase();
    const chainId = Number(row.onchain_chain_id);
    if (Number(row.evidence_count) > 0 || now <= windowEnd) continue;
    if (!/^[1-9][0-9]*$/.test(marketId) || !/^0x[0-9a-f]{40}$/.test(manager) || !Number.isSafeInteger(chainId) || chainId <= 0) continue;
    refs.push({ key: row.id as string, chainId, manager: manager as `0x${string}`, marketId });
  }
  const finished = refs.length > 0 ? await finishedMarkets(refs) : new Set<string>();
  return rows.map(({ row, windowEnd }) => ({
    proposalId: row.id as string,
    hasEvidence: Number(row.evidence_count) > 0,
    lastAttemptedAt: row.last_attempted_at ? new Date(row.last_attempted_at).toISOString() : null,
    lastError: (row.last_error as string | null) ?? null,
    windowEndsAt: new Date(windowEnd).toISOString(),
    finishedOnChain: finished.has(row.id as string),
  }));
}
