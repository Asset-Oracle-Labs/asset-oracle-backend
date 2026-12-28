import { createHash, randomUUID } from "node:crypto";
import { isCurrentTemplateId, loadCurrentTemplateKeys } from "./currentTemplates.js";
import { database } from "../config/database.js";
import type { MarketProposalInput } from "./marketValidation.js";
import { validateCandidateForPromotion } from "./marketCandidateEligibility.js";
import { createAutomatedMarketProposal, type StoredMarketProposal } from "./marketStore.js";
import { CREATED_TODAY_LAGOS_SQL, type GroupQuota } from "./generationLimit.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";

/** A candidate whose market closes within this many minutes no longer blocks the next market of its type. */
export const RELEASE_BEFORE_CLOSE_MINUTES = 180;

export type MarketCandidate = {
  id: string;
  templateId: string;
  category: MarketProposalInput["category"];
  proposal: MarketProposalInput;
  status: "PENDING_REVIEW" | "DISMISSED" | "PROMOTED" | "EXPIRED";
  createdAt: string;
};

export async function initializeMarketGenerationStore(): Promise<void> {
  // Owner, 23 Dec 2026: each category's run today, with the templates it could not make, so the retry runs later in
  // the morning try only those (and a category whose run never finished, in full).
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_generation_category_days (
      network TEXT NOT NULL,
      lagos_day DATE NOT NULL,
      category TEXT NOT NULL,
      failed_template_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (network, lagos_day, category)
    )
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_generation_state (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      next_category_index INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query(`
    INSERT INTO market_generation_state (id, next_category_index)
    VALUES (1, 0) ON CONFLICT (id) DO NOTHING
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_generation_candidates (
      id UUID PRIMARY KEY,
      template_id TEXT NOT NULL,
      category TEXT NOT NULL,
      proposal JSONB NOT NULL,
      proposal_hash TEXT NOT NULL CHECK (proposal_hash ~ '^[a-f0-9]{64}$'),
      status TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
        CHECK (status IN ('PENDING_REVIEW', 'DISMISSED', 'PROMOTED', 'EXPIRED')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Upgrade existing installations without changing candidate records.
  await database.query(`ALTER TABLE market_generation_candidates DROP CONSTRAINT IF EXISTS market_generation_candidates_status_check`);
  await database.query(`ALTER TABLE market_generation_candidates ADD CONSTRAINT market_generation_candidates_status_check CHECK (status IN ('PENDING_REVIEW', 'DISMISSED', 'PROMOTED', 'EXPIRED'))`);
  await database.query(`ALTER TABLE market_generation_candidates DROP CONSTRAINT IF EXISTS market_generation_candidates_proposal_hash_key`);
  await database.query(`CREATE UNIQUE INDEX IF NOT EXISTS market_generation_candidates_active_hash_idx ON market_generation_candidates (proposal_hash) WHERE status <> 'EXPIRED'`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS market_generation_candidates_status_created_idx
    ON market_generation_candidates (status, created_at DESC)
  `);
}

type CandidateQueryExecutor = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

export const CATEGORIES = ["Digital Assets", "Economics", "Regional", "RWA", "Sports"] as const;

/**
 * Holds the rotation row lock while candidate writes run. The cursor update and
 * candidate inserts commit together, so a failed batch cannot skip a category.
 */
export function selectNextEnabledCategory(
  startIndex: number,
  enabledCategories: readonly MarketProposalInput["category"][],
): { category: MarketProposalInput["category"]; index: number } {
  if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex >= CATEGORIES.length) {
    throw new Error("Market generation category cursor is outside the supported range.");
  }
  const enabled = new Set(enabledCategories);
  if (enabled.size === 0 || enabled.size !== enabledCategories.length ||
      [...enabled].some((category) => !CATEGORIES.includes(category as typeof CATEGORIES[number]))) {
    throw new Error("Market generation requires a non-empty list of unique supported categories.");
  }
  for (let offset = 0; offset < CATEGORIES.length; offset++) {
    const index = (startIndex + offset) % CATEGORIES.length;
    const category = CATEGORIES[index];
    if (enabled.has(category)) return { category, index };
  }
  throw new Error("No enabled market generation category is available.");
}

export async function generateWithinNextCategory<T>(
  work: (category: MarketProposalInput["category"], client: CandidateQueryExecutor) => Promise<T>,
  enabledCategories: readonly MarketProposalInput["category"][] = CATEGORIES,
  /** Owner, 22 Dec 2026: each category has its own fixed run time. A run given its category uses it and leaves the
   * rotation cursor alone; a run without one (a time not in the schedule, or a manual run) takes the next in turn. */
  fixedCategory?: MarketProposalInput["category"],
): Promise<{ category: MarketProposalInput["category"]; result: T }> {
  if (fixedCategory !== undefined && !CATEGORIES.includes(fixedCategory as typeof CATEGORIES[number])) {
    throw new Error(`Unknown market generation category: ${fixedCategory}.`);
  }
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const state = await client.query(
      "SELECT next_category_index FROM market_generation_state WHERE id=1 FOR UPDATE",
    );
    const index = Number((state.rows[0] as { next_category_index?: number } | undefined)?.next_category_index ?? 0);
    const selected = fixedCategory !== undefined
      ? { category: fixedCategory, index: -1 }
      : selectNextEnabledCategory(index, enabledCategories);
    // Once a candidate's market window has closed, release its identity so a recurring
    // template can generate a fresh market. Pending, promoted and dismissed candidates
    // all count; before this, only unreviewed candidates were released and each
    // template produced a single market forever.
    // A 24-hour market closes 24 hours after the run that made it, so the next day's run comes a few seconds before
    // it closes. Found 15 Dec 2026: that made every daily type open only every other day. A candidate whose market
    // closes within the next three hours is released too, so a daily type opens every day and a weekly type every
    // week at its run. Three hours, not 30 minutes (16 Dec 2026): the runs take turns by category between 05:00 and
    // 07:30 UTC, so a category's run moves 30 minutes earlier each day and comes up to an hour earlier a week later.
    // Match markets need six hours' lead, so none of them is released early enough to be proposed twice.
    await client.query(`UPDATE market_generation_candidates SET status='EXPIRED' WHERE status IN ('PENDING_REVIEW', 'PROMOTED', 'DISMISSED') AND proposal->>'closesAt' IS NOT NULL AND (proposal->>'closesAt')::timestamptz <= NOW() + INTERVAL '${RELEASE_BEFORE_CLOSE_MINUTES} minutes'`);
    await releaseOldContractCandidates(client);
    const category = selected.category;
    const result = await work(category, client);
    if (selected.index >= 0) {
      await client.query(
        "UPDATE market_generation_state SET next_category_index=$1, updated_at=NOW() WHERE id=1",
        [(selected.index + 1) % CATEGORIES.length],
      );
    }
    await client.query("COMMIT");
    return { category, result };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function saveMarketCandidate(
  input: {
    templateId: string;
    proposal: MarketProposalInput;
    closeAfterMinutes: number;
    resolveAfterMinutes: number;
    /** Set for price-relative templates: identifies the template, since the question text changes with the price. */
    dynamicKey?: string;
    /** MARKET_GENERATION_DAILY_PER_GROUP: today's quota for this template's group (see generationLimit.ts). */
    quota?: GroupQuota;
  },
  executor?: CandidateQueryExecutor,
): Promise<{ candidate: MarketCandidate | null; inserted: boolean; limited?: boolean }> {
  const queryExecutor = executor ?? database as unknown as CandidateQueryExecutor;
  // MARKET_GENERATION_DAILY_PER_GROUP: stop once the group, or this template's share of it, is used up for today.
  if (input.quota) {
    const today = await queryExecutor.query(
      `SELECT COUNT(*)::int AS group_count, COUNT(*) FILTER (WHERE template_id = $2)::int AS template_count
         FROM market_generation_candidates WHERE template_id = ANY($1::text[]) AND status <> 'EXPIRED' AND ${CREATED_TODAY_LAGOS_SQL}`,
      [input.quota.groupTemplateIds, input.templateId],
    );
    const row = (today.rows[0] ?? {}) as { group_count?: number; template_count?: number };
    if (Number(row.group_count ?? 0) >= input.quota.groupLimit || Number(row.template_count ?? 0) >= input.quota.templateLimit) {
      return { candidate: null, inserted: false, limited: true };
    }
  }
  // Owner, 14 Dec 2026: no repetition. Two templates can word the same question (a weekly "+4%" range and a "+5%"
  // threshold both rounded to 1,550 USD), and their hashes differ, so the hash alone let both go live. Skip a
  // candidate whose question is already open, as a candidate or as a market on the current contract.
  if (await isQuestionAlreadyOpen(input.proposal.question, queryExecutor)) return { candidate: null, inserted: false };
  const hash = createMarketCandidateHash(input.proposal, {
    closeAfterMinutes: input.closeAfterMinutes,
    resolveAfterMinutes: input.resolveAfterMinutes,
    ...(input.dynamicKey ? { dynamicKey: input.dynamicKey } : {}),
  });
  const id = randomUUID();
  const result = await queryExecutor.query(
    `INSERT INTO market_generation_candidates
      (id, template_id, category, proposal, proposal_hash)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (proposal_hash) WHERE status <> 'EXPIRED' DO NOTHING
     RETURNING id, template_id, category, proposal, status, created_at`,
    [id, input.templateId, input.proposal.category, JSON.stringify(input.proposal), hash],
  );
  if (!result.rows[0]) return { candidate: null, inserted: false };
  return { candidate: mapCandidate(result.rows[0]), inserted: true };
}

/** The question as compared for repetition: trimmed, spaces collapsed, lower case. */
export function normalizedQuestion(question: string): string {
  return question.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * True when a market with this question is still open: a candidate that has not expired and has not closed, or a
 * market waiting or approved that has not closed, on the current contract (or not yet published). A market left on
 * an older contract does not count, so the old-contract re-make (releaseOldContractCandidates) still works.
 */
export async function isQuestionAlreadyOpen(
  question: string,
  executor?: CandidateQueryExecutor,
  current = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
): Promise<boolean> {
  const queryExecutor = executor ?? database as unknown as CandidateQueryExecutor;
  const manager = current?.trim().toLowerCase() ?? "";
  const result = await queryExecutor.query(
    `SELECT 1 FROM market_generation_candidates c
      WHERE c.status <> 'EXPIRED'
        AND lower(regexp_replace(btrim(c.proposal->>'question'), '\\s+', ' ', 'g')) = $1
        AND (c.proposal->>'closesAt' IS NULL OR (c.proposal->>'closesAt')::timestamptz > NOW())
     UNION ALL
     SELECT 1 FROM market_proposals p
      WHERE p.status IN ('PENDING_APPROVAL', 'APPROVED')
        AND lower(regexp_replace(btrim(p.question), '\\s+', ' ', 'g')) = $1
        AND p."closesAt" > NOW()
        AND (p.onchain_manager_address IS NULL OR $2 = '' OR lower(p.onchain_manager_address) = $2)
     LIMIT 1`,
    [normalizedQuestion(question), /^0x[0-9a-f]{40}$/.test(manager) ? manager : ""],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

/**
 * Identity of a price-relative candidate: the template definition, not the calculated question and target,
 * which change with the price.
 */
export function createDynamicCandidateHash(input: {
  category: string;
  dynamicKey: string;
  closeAfterMinutes: number;
  resolveAfterMinutes: number;
}): string {
  return createHash("sha256").update(JSON.stringify({
    dynamicKey: input.dynamicKey,
    category: input.category,
    closeAfterMinutes: input.closeAfterMinutes,
    resolveAfterMinutes: input.resolveAfterMinutes,
  })).digest("hex");
}

/**
 * Which of these identities already have a live (not expired) candidate? Lets the generator skip
 * a template without making a price lookup when today's candidate already exists.
 */
export async function findActiveCandidateHashes(
  hashes: readonly string[],
  executor?: CandidateQueryExecutor,
): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const queryExecutor = executor ?? database as unknown as CandidateQueryExecutor;
  const result = await queryExecutor.query(
    `SELECT proposal_hash FROM market_generation_candidates
      WHERE proposal_hash = ANY($1::text[]) AND status <> 'EXPIRED'`,
    [[...hashes]],
  );
  return new Set(result.rows.map((row: { proposal_hash: string }) => row.proposal_hash));
}

/** Stable identity excludes runtime-generated observation, closing and resolution timestamps. */
export function createMarketCandidateHash(
  proposal: MarketProposalInput,
  schedule: { closeAfterMinutes: number; resolveAfterMinutes: number; dynamicKey?: string },
): string {
  if (schedule.dynamicKey) {
    return createDynamicCandidateHash({
      category: proposal.category,
      dynamicKey: schedule.dynamicKey,
      closeAfterMinutes: schedule.closeAfterMinutes,
      resolveAfterMinutes: schedule.resolveAfterMinutes,
    });
  }
  const identity = {
    category: proposal.category,
    question: proposal.question.trim(),
    description: proposal.description.trim(),
    sport: proposal.sport ?? null,
    sourceId: proposal.resolutionRule.sourceId.trim().toLowerCase(),
    metric: proposal.resolutionRule.metric.trim(),
    comparison: proposal.resolutionRule.comparison,
    closeAfterMinutes: schedule.closeAfterMinutes,
    resolveAfterMinutes: schedule.resolveAfterMinutes,
    targetValue: proposal.resolutionRule.targetValue,
    currency: proposal.resolutionRule.currency?.trim().toUpperCase() ?? null,
    query: proposal.resolutionRule.query ?? {},
  };
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)]),
      );
    }
    return value;
  };
  return createHash("sha256").update(JSON.stringify(canonical(identity))).digest("hex");
}

function mapCandidate(row: any): MarketCandidate {
  return {
    id: row.id,
    templateId: row.template_id,
    category: row.category === "Crypto" ? "Digital Assets" : row.category,
    proposal: (() => { const proposal = typeof row.proposal === "string" ? JSON.parse(row.proposal) : row.proposal; return proposal.category === "Crypto" ? { ...proposal, category: "Digital Assets" } : proposal; })(),
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/**
 * Expires waiting candidates whose template is no longer in the current list, so a market type the owner removed
 * can never be approved or published from a candidate generated before the change. Returns how many were expired.
 */
export async function expireRemovedTemplateCandidates(currentTemplateIds: readonly string[]): Promise<number> {
  if (currentTemplateIds.length === 0) return 0;
  const result = await database.query(
    `UPDATE market_generation_candidates SET status='EXPIRED'
     WHERE status='PENDING_REVIEW' AND NOT (template_id = ANY($1::text[]))`,
    [currentTemplateIds],
  );
  return result.rowCount ?? 0;
}

export async function listPendingMarketCandidates(limit = 100, order: "newest" | "oldest" = "newest"): Promise<MarketCandidate[]> {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const result = await database.query(
    `SELECT id, template_id, category, proposal, status, created_at
     FROM market_generation_candidates
     WHERE status='PENDING_REVIEW'
     ORDER BY created_at ${order === "oldest" ? "ASC" : "DESC"} LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map(mapCandidate);
}


/**
 * Generated markets a stopped generator run left waiting: older than minAgeMinutes, and not already left for the owner
 * with a reason (those stay for the owner or the next generator run, so they are not retried every minute).
 */
export async function listInterruptedMarketCandidates(minAgeMinutes = 2, limit = 1000): Promise<MarketCandidate[]> {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const result = await database.query(
    `SELECT c.id, c.template_id, c.category, c.proposal, c.status, c.created_at
     FROM market_generation_candidates c
     WHERE c.status='PENDING_REVIEW'
       AND c.created_at < NOW() - make_interval(mins => $1::int)
       AND NOT EXISTS (
         SELECT 1 FROM notification_log n
         WHERE n.notification_key IN ('admin|auto-approve-invalid:' || c.id::text, 'auto-approve-invalid:' || c.id::text)
       )
     ORDER BY c.created_at ASC LIMIT $2`,
    [Math.max(0, Math.floor(minAgeMinutes)), safeLimit],
  );
  return result.rows.map(mapCandidate);
}

export async function reviewMarketCandidate(input: {
  candidateId: string;
  decision: "DISMISSED" | "PROMOTED";
  reviewerAddress: string;
}): Promise<{ result: "UPDATED" | "NOT_FOUND" | "CONFLICT" | "INVALID"; proposal?: StoredMarketProposal; reason?: string }> {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const candidateResult = await client.query<{
      id: string;
      template_id: string;
      category: string;
      proposal: MarketProposalInput | string;
      status: MarketCandidate["status"];
    }>(
      `SELECT id, template_id, category, proposal, status
       FROM market_generation_candidates WHERE id=$1 FOR UPDATE`,
      [input.candidateId],
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) {
      await client.query("ROLLBACK");
      return { result: "NOT_FOUND" };
    }
    if (candidate.status !== "PENDING_REVIEW") {
      await client.query("ROLLBACK");
      return { result: "CONFLICT" };
    }

    let proposal: StoredMarketProposal | undefined;
    if (input.decision === "PROMOTED") {
      // A candidate from a template the owner has since removed (old football draw or away-win markets, WNT,
      // Shalom, …) is never promoted.
      const current = loadCurrentTemplateKeys();
      if (current && !isCurrentTemplateId(candidate.template_id, current)) {
        await client.query("ROLLBACK");
        return { result: "INVALID", reason: `its market type (${candidate.template_id}) has been removed` };
      }
      const rawProposal = typeof candidate.proposal === "string"
        ? JSON.parse(candidate.proposal) as unknown
        : candidate.proposal;
      const eligibility = validateCandidateForPromotion(rawProposal, candidate.category);
      if (!eligibility.valid) {
        await client.query("ROLLBACK");
        return { result: "INVALID", reason: eligibility.reason };
      }
      proposal = await createAutomatedMarketProposal(eligibility.proposal, client);
    }

    const updated = await client.query(
      `UPDATE market_generation_candidates
       SET status=$2 WHERE id=$1 AND status='PENDING_REVIEW' RETURNING id`,
      [input.candidateId, input.decision],
    );
    if ((updated.rowCount ?? updated.rows.length) !== 1) {
      throw new Error("Candidate review state changed concurrently.");
    }
    await client.query("COMMIT");
    return { result: "UPDATED", ...(proposal ? { proposal } : {}) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * After a contract redeploy, a market published on an older contract no longer exists for the site or the bot. Its
 * candidate is released (EXPIRED), so the generator makes the market again on the current contract, and it stops
 * counting towards the daily limit. Candidates whose market is on the current contract are never touched.
 * Returns how many were released.
 */
export async function releaseOldContractCandidates(executor?: CandidateQueryExecutor, current = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS): Promise<number> {
  const manager = current?.trim().toLowerCase() ?? "";
  if (!/^0x[0-9a-f]{40}$/.test(manager)) return 0;
  const queryExecutor = executor ?? database as unknown as CandidateQueryExecutor;
  const result = await queryExecutor.query(
    `UPDATE market_generation_candidates c SET status = 'EXPIRED'
      WHERE c.status <> 'EXPIRED'
        AND EXISTS (SELECT 1 FROM market_proposals p
                     WHERE lower(btrim(p.question)) = lower(btrim(c.proposal->>'question'))
                       AND p.onchain_manager_address IS NOT NULL AND lower(p.onchain_manager_address) <> $1)
        AND NOT EXISTS (SELECT 1 FROM market_proposals p
                         WHERE lower(btrim(p.question)) = lower(btrim(c.proposal->>'question'))
                           AND (lower(p.onchain_manager_address) = $1 OR (p.onchain_manager_address IS NULL AND p.status IN ('PENDING_APPROVAL', 'APPROVED') AND p."closesAt" > NOW())))`,
    [manager],
  );
  return result.rowCount ?? 0;
}

/**
 * Owner, 11 Dec 2026: one AssetClaw market at a time. True while an AssetClaw market is still open for stakes, either
 * as a generated candidate (waiting for review or published) or as a market proposal waiting or approved. The next
 * AssetClaw market opens only once this is false. Reading both tables covers markets that were published again after
 * a contract redeploy, whose candidates were released while the market stayed open.
 */
export async function isAssetClawMarketOpen(executor?: CandidateQueryExecutor, source = "assetclaw"): Promise<boolean> {
  const queryExecutor = executor ?? database as unknown as CandidateQueryExecutor;
  const result = await queryExecutor.query(
    `SELECT 1 FROM market_generation_candidates
      WHERE status IN ('PENDING_REVIEW', 'PROMOTED')
        AND lower(btrim(proposal->'resolutionRule'->>'sourceId')) = $1
        AND proposal->>'closesAt' IS NOT NULL AND (proposal->>'closesAt')::timestamptz > NOW()
     UNION ALL
     SELECT 1 FROM market_proposals
      WHERE status IN ('PENDING_APPROVAL', 'APPROVED')
        AND lower(btrim("resolutionRule"->>'sourceId')) = $1
        AND "closesAt" > NOW()
     LIMIT 1`,
    [source],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

/** When each template last made a candidate (any status), so AssetClaw markets take turns: the longest-waiting goes next. */
export async function lastCandidateTimes(templateIds: readonly string[], executor?: CandidateQueryExecutor): Promise<Map<string, number>> {
  if (templateIds.length === 0) return new Map();
  const queryExecutor = executor ?? database as unknown as CandidateQueryExecutor;
  const result = await queryExecutor.query(
    `SELECT template_id, MAX(created_at) AS last_at FROM market_generation_candidates
      WHERE template_id = ANY($1::text[]) GROUP BY template_id`,
    [[...templateIds]],
  );
  const times = new Map<string, number>();
  for (const row of result.rows as Array<{ template_id: string; last_at: string | Date }>) {
    const at = new Date(row.last_at).getTime();
    if (Number.isFinite(at)) times.set(row.template_id, at);
  }
  return times;
}

/** Records a category's finished run for the day: the templates it could not make (empty when everything worked). */
export async function recordCategoryRun(network: string, lagosDay: string, category: string, failedTemplateIds: readonly string[]): Promise<void> {
  await database.query(
    `INSERT INTO market_generation_category_days (network, lagos_day, category, failed_template_ids, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, NOW())
     ON CONFLICT (network, lagos_day, category) DO UPDATE SET failed_template_ids = EXCLUDED.failed_template_ids, updated_at = NOW()`,
    [network, lagosDay, category, JSON.stringify([...new Set(failedTemplateIds)].sort())],
  );
}

/** Each category's run today: its failed templates, or no entry when the category has not finished a run today. */
export async function categoryRunsForDay(network: string, lagosDay: string): Promise<Map<string, string[]>> {
  const result = await database.query(
    "SELECT category, failed_template_ids FROM market_generation_category_days WHERE network=$1 AND lagos_day=$2",
    [network, lagosDay],
  );
  const runs = new Map<string, string[]>();
  for (const row of result.rows as Array<{ category: string; failed_template_ids: unknown }>) {
    runs.set(row.category, Array.isArray(row.failed_template_ids) ? row.failed_template_ids.map(String) : []);
  }
  return runs;
}

/**
 * Pure: what a retry run does for each category. A category with no finished run today runs in full; one with
 * failed templates tries only those; one where everything worked is left alone (no provider calls at all).
 */
export function planRetries(
  categories: readonly string[],
  runs: ReadonlyMap<string, readonly string[]>,
  newTemplates: ReadonlyMap<string, readonly string[]> = new Map(),
): Array<{ category: string; only?: Set<string> }> {
  const plan: Array<{ category: string; only?: Set<string> }> = [];
  for (const category of categories) {
    const failed = runs.get(category);
    if (failed === undefined) { plan.push({ category }); continue; }
    // Market types added after the category's run today (owner, 25 Dec 2026: the Asset Chain markets were merged an
    // hour after the Digital Assets run) are tried too, so they need not wait for tomorrow.
    const only = new Set([...failed, ...(newTemplates.get(category) ?? [])]);
    if (only.size > 0) plan.push({ category, only });
  }
  return plan;
}

/**
 * Pure: per category, the templates that have never made a market (no candidate at all, under any status): new market
 * types. Discovery templates make their markets under other ids, so they are left out.
 */
export function neverMadeTemplatesByCategory(
  templates: ReadonlyArray<{ id: string; category: string; discover?: boolean }>,
  made: ReadonlySet<string>,
): Map<string, string[]> {
  const byCategory = new Map<string, string[]>();
  for (const template of templates) {
    if (template.discover || made.has(template.id)) continue;
    byCategory.set(template.category, [...(byCategory.get(template.category) ?? []), template.id]);
  }
  return byCategory;
}

/** Which of these template ids have ever made a market candidate. */
export async function templatesEverMade(templateIds: readonly string[]): Promise<Set<string>> {
  if (templateIds.length === 0) return new Set();
  const result = await database.query(
    "SELECT DISTINCT template_id FROM market_generation_candidates WHERE template_id = ANY($1::text[])",
    [templateIds],
  );
  return new Set((result.rows as Array<{ template_id: string }>).map((row) => String(row.template_id)));
}
