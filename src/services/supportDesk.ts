import { randomUUID } from "node:crypto";
import { formatUnits, getAddress } from "viem";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { createEvmPublicClient } from "../config/chainRegistry.js";
import { ensureSchema } from "./schemaSetup.js";
import { QUICK_ROUNDS_ABI } from "../mcp/actions.js";
import { QUICK_STATES } from "../mcp/common.js";
import { quickContracts } from "./quickRoundsPoints.js";

/**
 * Support desk (owner's request, 12 Dec 2026): what the Support admin wallet does on the Support Admin page.
 *
 * Help users, looking only: a wallet's stakes, wins, claims and refunds; why a market is in its state; a wallet's
 * Quick Rounds bets and claims; a wallet's points and referral link. Prepare things for the owner, who decides:
 * flag a market, pre-check user proposals, and escalate a user's problem. (Suggesting release dates was left out:
 * official-release markets were dropped on 5 Dec 2026.)
 *
 * The Support admin never reaches fees, treasury, approving markets, settlement, validators, contract settings or
 * the admin wallet list. Nothing here moves money or writes to a contract; the routes check the wallet on every call.
 */

// ---------------------------------------------------------------- explain a market's state (pure)

export type MarketSnapshot = {
  status: number;
  outcome: number;
  closeTime: bigint | number;
  resolvedAt: bigint | number;
  challengePeriod: bigint | number;
  totalYes: bigint;
  totalNo: bigint;
};

export type MarketExplanation = { state: string; summary: string; userCan: string };

const STATE_NAMES = ["OPEN", "CLOSED", "DISPUTED", "SETTLED", "REFUNDABLE", "CANCELLED", "ARBITRATION"] as const;

/** Pure: a market's state in plain words, for the Support admin to read out to a user. */
export function explainMarketState(market: MarketSnapshot, nowMs: number): MarketExplanation {
  const now = Math.floor(nowMs / 1000);
  const closes = Number(market.closeTime);
  const state = STATE_NAMES[market.status] ?? `STATUS_${market.status}`;
  const oneSided = market.totalYes === 0n || market.totalNo === 0n;
  switch (market.status) {
    case 0:
      if (now < closes) return { state: "OPEN", summary: "The market is open and taking predictions.", userCan: "Predict until it closes. Nothing is owed yet." };
      return {
        state: "OPEN",
        summary: "Its close time has passed, but the contract hasn't been closed yet. The bot closes markets shortly after their close time.",
        userCan: "Wait. No new predictions are accepted, and nothing can be claimed until the result is in.",
      };
    case 1:
      return {
        state: "WAITING_ON_VALIDATORS",
        summary: oneSided
          ? "The market has closed. Only one side had predictions, so it is expected to be refunded rather than settled."
          : "The market has closed and is waiting for the validators (Asset Oracle Verify) to agree on the result.",
        userCan: "Wait. Winnings or refunds can be claimed once the result is final.",
      };
    case 2:
    case 6:
      return {
        state: market.status === 2 ? "DISPUTED" : "ARBITRATION",
        summary: "Someone challenged the proposed result, so it is being checked again before it becomes final.",
        userCan: "Wait for the final result. Nothing can be claimed yet.",
      };
    case 3: {
      const result = market.outcome === 1 ? "YES" : market.outcome === 2 ? "NO" : market.outcome === 3 ? "INVALID" : "no result";
      return {
        state: "SETTLED",
        summary: `The market is settled with the result ${result}.`,
        userCan: market.outcome === 1 || market.outcome === 2
          ? `Wallets that predicted ${result} can claim winnings. Payouts are usually sent automatically; if one is missing, it can be claimed on the market page.`
          : "Every wallet can take its stake back on the market page.",
      };
    }
    case 4:
      return {
        state: "REFUNDED",
        summary: oneSided
          ? "The market is refunded because only one side had predictions, so there was nobody to win from."
          : market.outcome === 3
            ? "The market is refunded because the result was ruled invalid."
            : "The market is refunded because no final result came in time.",
        userCan: "Every wallet gets its full stake back. Refunds are usually sent automatically; if one is missing, it can be claimed on the market page.",
      };
    case 5:
      return {
        state: "CANCELLED",
        summary: "The market was cancelled, so every prediction is returned.",
        userCan: "Every wallet gets its full stake back, sent automatically or claimed on the market page.",
      };
    default:
      return { state, summary: "This state isn't one the Support page knows how to explain. Escalate it to the owner.", userCan: "Escalate to the owner." };
  }
}

// ---------------------------------------------------------------- Quick Rounds (pure + chain read)

export type QuickBetRow = { contract: string; asset: string; round: string; up: boolean; amount: string; decimals: number | null };
export type QuickBetView = {
  asset: string; round: string; roundStartsAt: string; side: "UP" | "DOWN"; amount: string | null; state: string;
  claimed: boolean | null; claimable: string | null; refund: boolean; note: string;
};

/** Pure: one Quick Rounds bet in words, from the contract's state, position and claimable amount. */
export function describeQuickBet(
  bet: QuickBetRow,
  read: { state: number; claimed: boolean; payout: bigint; refund: boolean } | null,
): QuickBetView {
  const decimals = bet.decimals ?? 18;
  const amount = formatUnits(BigInt(bet.amount), decimals);
  const base = {
    asset: bet.asset, round: bet.round, roundStartsAt: new Date(Number(bet.round) * 1000).toISOString(), side: bet.up ? "UP" as const : "DOWN" as const, amount,
  };
  if (!read) return { ...base, state: "UNKNOWN", claimed: null, claimable: null, refund: false, note: "Couldn't read this round from the chain just now." };
  const state = QUICK_STATES[read.state] ?? String(read.state);
  const claimable = read.payout > 0n ? formatUnits(read.payout, decimals) : null;
  const won = (state === "UP_WON" && bet.up) || (state === "DOWN_WON" && !bet.up);
  let note: string;
  if (state === "BETTING" || state === "LIVE" || state === "WAITING_FOR_PRICE") note = "The round hasn't finished yet.";
  else if (read.claimed) note = state === "REFUND" ? "Refund already taken." : "Winnings already taken.";
  else if (state === "REFUND") note = "Refunded round: the stake can be taken back on the Quick Rounds page (My bets).";
  else if (won) note = "Won and not taken yet: it can be claimed on the Quick Rounds page (My bets).";
  else if (state === "UP_WON" || state === "DOWN_WON") note = "This bet lost, so nothing is owed.";
  else note = "No result for this round yet.";
  return { ...base, state, claimed: read.claimed, claimable, refund: read.refund, note };
}

const QUICK_LOOKUP_LIMIT = 30;

/** A wallet's newest Quick Rounds bets with each round's state and anything still to claim. */
export async function quickRoundsHistory(wallet: string): Promise<{ bets: QuickBetView[]; note?: string }> {
  const contracts = quickContracts();
  if (contracts.length === 0) return { bets: [], note: "Quick Rounds aren't set up on this network." };
  let rows: QuickBetRow[];
  try {
    const result = await database.query<QuickBetRow>(
      `SELECT b.contract, b.asset, b.round::text AS round, b.up, b.amount::text AS amount, c.decimals
         FROM quick_round_bets b LEFT JOIN quick_round_cursors c ON c.contract = b.contract
        WHERE b.wallet = $1 ORDER BY b.round DESC, b.block_number DESC LIMIT ${QUICK_LOOKUP_LIMIT}`,
      [wallet.toLowerCase()],
    );
    rows = result.rows;
  } catch {
    return { bets: [], note: "The Quick Rounds bet list isn't available yet on this network." };
  }
  if (rows.length === 0) return { bets: [], note: "No Quick Rounds bets found for this wallet since bet tracking started." };
  const client = createEvmPublicClient(NETWORK.chainId);
  const account = getAddress(wallet);
  const bets = await Promise.all(rows.map(async (row) => {
    try {
      const address = getAddress(row.contract);
      const round = BigInt(row.round);
      const [data, position, claimable] = await Promise.all([
        client.readContract({ address, abi: QUICK_ROUNDS_ABI, functionName: "getRound", args: [round] }),
        client.readContract({ address, abi: QUICK_ROUNDS_ABI, functionName: "positionOf", args: [round, account] }),
        client.readContract({ address, abi: QUICK_ROUNDS_ABI, functionName: "claimableOf", args: [round, account] }),
      ]);
      return describeQuickBet(row, { state: Number(data[7]), claimed: position[2], payout: claimable[0], refund: claimable[2] });
    } catch {
      return describeQuickBet(row, null);
    }
  }));
  return { bets };
}

// ---------------------------------------------------------------- stored items: flags, pre-checks, cases

export const FLAG_REASONS = ["BAD_SOURCE", "UNCLEAR_QUESTION", "WRONG_DATE", "WRONG_RESULT", "OTHER"] as const;
export type FlagReason = typeof FLAG_REASONS[number];
export const PRECHECK_VERDICTS = ["LOOKS_GOOD", "NEEDS_WORK"] as const;
export type PrecheckVerdict = typeof PRECHECK_VERDICTS[number];

async function createTables(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS support_market_flags (
      id UUID PRIMARY KEY,
      network TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      market_id TEXT NOT NULL,
      question TEXT,
      reason TEXT NOT NULL,
      note TEXT NOT NULL,
      flagged_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'DONE')),
      owner_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS support_market_flags_open_idx ON support_market_flags (network, status, created_at DESC)");
  await database.query(`
    CREATE TABLE IF NOT EXISTS support_proposal_checks (
      proposal_id TEXT PRIMARY KEY,
      verdict TEXT NOT NULL CHECK (verdict IN ('LOOKS_GOOD', 'NEEDS_WORK')),
      note TEXT NOT NULL,
      checked_by TEXT NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS support_cases (
      id UUID PRIMARY KEY,
      network TEXT NOT NULL,
      user_wallet TEXT NOT NULL,
      chain_id INTEGER,
      market_id TEXT,
      summary TEXT NOT NULL,
      opened_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'DONE')),
      owner_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS support_cases_open_idx ON support_cases (network, status, created_at DESC)");
}

const ensureTables = () => ensureSchema("support-desk", createTables);

export type MarketFlag = {
  id: string; chainId: number; marketId: string; question: string | null; reason: FlagReason; note: string;
  flaggedBy: string; status: "OPEN" | "DONE"; ownerNote: string | null; createdAt: string; closedAt: string | null;
};
export type SupportCase = {
  id: string; userWallet: string; chainId: number | null; marketId: string | null; summary: string; openedBy: string;
  status: "OPEN" | "DONE"; ownerNote: string | null; createdAt: string; closedAt: string | null;
};
export type ProposalCheck = { proposalId: string; verdict: PrecheckVerdict; note: string; checkedBy: string; checkedAt: string };

const iso = (value: Date | string | null) => value === null ? null : new Date(value).toISOString();

type FlagRow = { id: string; chain_id: number; market_id: string; question: string | null; reason: FlagReason; note: string; flagged_by: string; status: "OPEN" | "DONE"; owner_note: string | null; created_at: Date; closed_at: Date | null };
const mapFlag = (row: FlagRow): MarketFlag => ({
  id: row.id, chainId: row.chain_id, marketId: row.market_id, question: row.question, reason: row.reason, note: row.note,
  flaggedBy: row.flagged_by, status: row.status, ownerNote: row.owner_note, createdAt: iso(row.created_at)!, closedAt: iso(row.closed_at),
});
type CaseRow = { id: string; user_wallet: string; chain_id: number | null; market_id: string | null; summary: string; opened_by: string; status: "OPEN" | "DONE"; owner_note: string | null; created_at: Date; closed_at: Date | null };
const mapCase = (row: CaseRow): SupportCase => ({
  id: row.id, userWallet: row.user_wallet, chainId: row.chain_id, marketId: row.market_id, summary: row.summary, openedBy: row.opened_by,
  status: row.status, ownerNote: row.owner_note, createdAt: iso(row.created_at)!, closedAt: iso(row.closed_at),
});

/** At most this many open flags or cases per Support wallet, so a mistake can't flood the owner. */
export const MAX_OPEN_PER_WALLET = 50;

export async function createMarketFlag(input: { chainId: number; marketId: string; question: string | null; reason: FlagReason; note: string; flaggedBy: string }): Promise<MarketFlag | "TOO_MANY" | "DUPLICATE"> {
  await ensureTables();
  const open = await database.query<{ total: string }>("SELECT COUNT(*)::text AS total FROM support_market_flags WHERE network = $1 AND flagged_by = $2 AND status = 'OPEN'", [NETWORK.name, input.flaggedBy]);
  if (Number(open.rows[0]?.total ?? 0) >= MAX_OPEN_PER_WALLET) return "TOO_MANY";
  const same = await database.query("SELECT 1 FROM support_market_flags WHERE network = $1 AND chain_id = $2 AND market_id = $3 AND reason = $4 AND status = 'OPEN'", [NETWORK.name, input.chainId, input.marketId, input.reason]);
  if (same.rows.length > 0) return "DUPLICATE";
  const result = await database.query<FlagRow>(
    `INSERT INTO support_market_flags (id, network, chain_id, market_id, question, reason, note, flagged_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [randomUUID(), NETWORK.name, input.chainId, input.marketId, input.question, input.reason, input.note, input.flaggedBy],
  );
  return mapFlag(result.rows[0]!);
}

/** Open flags first, then the 30 newest closed ones. */
export async function listMarketFlags(): Promise<MarketFlag[]> {
  await ensureTables();
  const result = await database.query<FlagRow>(
    `(SELECT * FROM support_market_flags WHERE network = $1 AND status = 'OPEN' ORDER BY created_at DESC LIMIT 200)
     UNION ALL
     (SELECT * FROM support_market_flags WHERE network = $1 AND status = 'DONE' ORDER BY closed_at DESC LIMIT 30)`,
    [NETWORK.name],
  );
  return result.rows.map(mapFlag);
}

export async function flagsForMarket(chainId: number, marketId: string): Promise<MarketFlag[]> {
  await ensureTables();
  const result = await database.query<FlagRow>(
    "SELECT * FROM support_market_flags WHERE network = $1 AND chain_id = $2 AND market_id = $3 ORDER BY created_at DESC LIMIT 20",
    [NETWORK.name, chainId, marketId],
  );
  return result.rows.map(mapFlag);
}

export async function closeMarketFlag(id: string, ownerNote: string | null): Promise<MarketFlag | null> {
  await ensureTables();
  const result = await database.query<FlagRow>(
    "UPDATE support_market_flags SET status = 'DONE', owner_note = $3, closed_at = NOW() WHERE id = $1 AND network = $2 AND status = 'OPEN' RETURNING *",
    [id, NETWORK.name, ownerNote],
  );
  return result.rows[0] ? mapFlag(result.rows[0]) : null;
}

export async function createSupportCase(input: { userWallet: string; chainId: number | null; marketId: string | null; summary: string; openedBy: string }): Promise<SupportCase | "TOO_MANY"> {
  await ensureTables();
  const open = await database.query<{ total: string }>("SELECT COUNT(*)::text AS total FROM support_cases WHERE network = $1 AND opened_by = $2 AND status = 'OPEN'", [NETWORK.name, input.openedBy]);
  if (Number(open.rows[0]?.total ?? 0) >= MAX_OPEN_PER_WALLET) return "TOO_MANY";
  const result = await database.query<CaseRow>(
    `INSERT INTO support_cases (id, network, user_wallet, chain_id, market_id, summary, opened_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [randomUUID(), NETWORK.name, input.userWallet, input.chainId, input.marketId, input.summary, input.openedBy],
  );
  return mapCase(result.rows[0]!);
}

export async function listSupportCases(): Promise<SupportCase[]> {
  await ensureTables();
  const result = await database.query<CaseRow>(
    `(SELECT * FROM support_cases WHERE network = $1 AND status = 'OPEN' ORDER BY created_at DESC LIMIT 200)
     UNION ALL
     (SELECT * FROM support_cases WHERE network = $1 AND status = 'DONE' ORDER BY closed_at DESC LIMIT 30)`,
    [NETWORK.name],
  );
  return result.rows.map(mapCase);
}

export async function closeSupportCase(id: string, ownerNote: string | null): Promise<SupportCase | null> {
  await ensureTables();
  const result = await database.query<CaseRow>(
    "UPDATE support_cases SET status = 'DONE', owner_note = $3, closed_at = NOW() WHERE id = $1 AND network = $2 AND status = 'OPEN' RETURNING *",
    [id, NETWORK.name, ownerNote],
  );
  return result.rows[0] ? mapCase(result.rows[0]) : null;
}

type CheckRow = { proposal_id: string; verdict: PrecheckVerdict; note: string; checked_by: string; checked_at: Date };
const mapCheck = (row: CheckRow): ProposalCheck => ({ proposalId: row.proposal_id, verdict: row.verdict, note: row.note, checkedBy: row.checked_by, checkedAt: iso(row.checked_at)! });

/** The Support admin's pre-check on a proposal. A later pre-check replaces the earlier one; it never decides anything. */
export async function saveProposalCheck(input: { proposalId: string; verdict: PrecheckVerdict; note: string; checkedBy: string }): Promise<ProposalCheck> {
  await ensureTables();
  const result = await database.query<CheckRow>(
    `INSERT INTO support_proposal_checks (proposal_id, verdict, note, checked_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (proposal_id) DO UPDATE SET verdict = EXCLUDED.verdict, note = EXCLUDED.note, checked_by = EXCLUDED.checked_by, checked_at = NOW()
     RETURNING *`,
    [input.proposalId, input.verdict, input.note, input.checkedBy],
  );
  return mapCheck(result.rows[0]!);
}

export async function proposalChecks(ids: readonly string[]): Promise<Map<string, ProposalCheck>> {
  if (ids.length === 0) return new Map();
  await ensureTables();
  const result = await database.query<CheckRow>("SELECT * FROM support_proposal_checks WHERE proposal_id = ANY($1::text[])", [ids as string[]]);
  return new Map(result.rows.map((row) => [row.proposal_id, mapCheck(row)]));
}

/** Pure: what a pre-check can see of a proposal. No payment, escrow or reviewer-only details. */
export function precheckView(proposal: {
  id: string; question: string; description: string; category: string; closesAt: string; resolvesAt: string;
  resolutionRule: unknown; status: string; submittedAt: string; walletAddress?: string | null;
}) {
  return {
    id: proposal.id, question: proposal.question, description: proposal.description, category: proposal.category,
    closesAt: proposal.closesAt, resolvesAt: proposal.resolvesAt, resolutionRule: proposal.resolutionRule,
    status: proposal.status, submittedAt: proposal.submittedAt, proposer: proposal.walletAddress ?? null,
  };
}
