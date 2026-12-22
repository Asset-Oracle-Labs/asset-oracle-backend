import { formatUnits } from "viem";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { EVM_CHAINS } from "../config/chainRegistry.js";
import { getFeeTokenDecimals } from "./feeToken.js";
import { pointsTargets, type PointsTarget } from "./pointsEngine.js";
import { createEvmPublicClient } from "../config/chainRegistry.js";
import { refundReason, type RefundReason } from "./refundReasons.js";

/**
 * The bell (owner's request, 12 Dec 2026). Payouts and refunds are sent automatically, so the bell tells people what
 * already happened: a result came in, winnings or a refund were paid into their wallet, and points they earned.
 * Everything here is public already (on-chain events and the points leaderboard), so reading needs no sign-in.
 * A refund also says why the market was refunded (owner's request, 21 Dec 2026; see refundReasons.ts).
 */
export type NotificationKind = "paid" | "refunded" | "result" | "points";
export type WalletNotification = {
  key: string;
  kind: NotificationKind;
  at: string;
  chainId: number;
  marketId: string | null;
  question: string | null;
  amount: string | null;
  outcome: "YES" | "NO" | null;
  points: number | null;
  pointsFor: string | null;
  /** Refunds only: why the market was refunded, or null when it couldn't be read. */
  refundReason: RefundReason | null;
};

const WINDOW_DAYS = 30;
const LIMIT = 40;

export const POINTS_FOR: Record<string, string> = {
  MARKET_SETTLED: "settled predictions",
  MARKET_REFUNDED: "refunded predictions",
  STREAK: "your daily streak",
  REFERRAL_SETTLED: "a referral",
  REFERRAL_REAL: "a referral who became a real user",
  REFERRAL_TENTH: "a referral's 10th prediction",
  JOIN_BONUS: "joining with a referral code",
  CONTENT_APPROVED: "approved ambassador content",
  VALIDATOR_VOTE: "validator votes",
  QUICK_ROUND: "Quick Rounds",
  MAKER_FILL: "filled orders you placed",
  QUALIFIED_PAID_SUBMISSION: "a published proposal",
  HOLDER_BOOST: "the holder booster",
  AMBASSADOR_BOOST: "the ambassador boost",
  ADJUSTMENT: "an adjustment",
  TESTNET_CARRYOVER: "your testnet points",
};

type EventRow = { event_name: string; market_id: string; amount: string | null; outcome: number | null; at: Date; tx_hash: string; log_index: number; question: string | null };
type PointRow = { event_type: string; day: string; points: string; at: Date };

/**
 * Pure: on-chain rows for one chain into bell items. A result is shown only when no payout says it already. A refund
 * carries its reason from `reasons` (read from the chain); without one, a market finalized INVALID still says so.
 */
export function eventItems(
  rows: readonly EventRow[],
  chainId: number,
  decimals: number | null,
  reasons: ReadonlyMap<string, RefundReason> = new Map(),
): WalletNotification[] {
  const invalidMarkets = new Set(rows.filter((row) => row.event_name === "MarketFinalized" && row.outcome === 3).map((row) => row.market_id));
  const paidMarkets = new Set(rows.filter((row) => row.event_name === "Claimed" || row.event_name === "Refunded").map((row) => row.market_id));
  const amount = (raw: string | null) => raw === null || decimals === null ? null : formatUnits(BigInt(raw.split(".")[0] || "0"), decimals);
  const items: WalletNotification[] = [];
  for (const row of rows) {
    const base = { chainId, marketId: row.market_id, question: row.question, at: new Date(row.at).toISOString(), points: null, pointsFor: null, refundReason: null };
    if (row.event_name === "Claimed") {
      items.push({ ...base, key: `paid:${chainId}:${row.tx_hash}:${row.log_index}`, kind: "paid", amount: amount(row.amount), outcome: null });
    } else if (row.event_name === "Refunded") {
      items.push({ ...base, key: `refunded:${chainId}:${row.tx_hash}:${row.log_index}`, kind: "refunded", amount: amount(row.amount), outcome: null,
        refundReason: reasons.get(row.market_id) ?? (invalidMarkets.has(row.market_id) ? "invalid" : null) });
    } else if (row.event_name === "MarketFinalized" && (row.outcome === 1 || row.outcome === 2) && !paidMarkets.has(row.market_id)) {
      items.push({ ...base, key: `result:${chainId}:${row.market_id}`, kind: "result", amount: null, outcome: row.outcome === 1 ? "YES" : "NO" });
    }
  }
  return items;
}

/** Pure: points per kind per Lagos day, one bell item each (Quick Rounds alone can be dozens a day). */
export function pointItems(rows: readonly PointRow[], chainId: number): WalletNotification[] {
  return rows.filter((row) => Number(row.points) > 0).map((row) => ({
    key: `points:${row.day}:${row.event_type}:${row.points}`,
    kind: "points" as const,
    at: new Date(row.at).toISOString(),
    chainId,
    marketId: null,
    question: null,
    amount: null,
    outcome: null,
    points: Number(row.points),
    pointsFor: POINTS_FOR[row.event_type] ?? "your activity",
    refundReason: null,
  }));
}

const MARKET_ABI = [
  { type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" }, { name: "stablecoin", type: "uint8" },
    { name: "question", type: "string" }, { name: "resolutionRules", type: "string" }, { name: "evidenceSource", type: "string" },
    { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" }, { name: "resolvedAt", type: "uint64" },
    { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" }, { name: "totalStaked", type: "uint256" },
    { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" }, { name: "evidenceHash", type: "bytes32" },
  ] }] },
  { type: "function", name: "verifyQuestionId", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "marketMinimumPerSide", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

/** A refunded market's reason never changes, so it is read from the chain once per market. */
const reasonCache = new Map<string, RefundReason>();
const REASON_CACHE_LIMIT = 5_000;

async function readRefundReason(chainId: number, manager: string, marketId: string): Promise<RefundReason | null> {
  const client = createEvmPublicClient(chainId);
  const address = manager as `0x${string}`;
  const id = BigInt(marketId);
  const optional = (functionName: "verifyQuestionId" | "marketMinimumPerSide") =>
    client.readContract({ address, abi: MARKET_ABI, functionName, args: [id] }).then((value) => value as bigint).catch(() => null);
  const [raw, questionId, minimumPerSide] = await Promise.all([
    client.readContract({ address, abi: MARKET_ABI, functionName: "getMarket", args: [id] }) as Promise<unknown>,
    optional("verifyQuestionId"),
    optional("marketMinimumPerSide"),
  ]);
  const market = raw as readonly unknown[] & { status?: number; outcome?: number; totalYes?: bigint; totalNo?: bigint };
  return refundReason({
    status: Number(market.status ?? market[14]),
    outcome: Number(market.outcome ?? market[13]),
    totalYes: BigInt((market.totalYes ?? market[10]) as bigint),
    totalNo: BigInt((market.totalNo ?? market[11]) as bigint),
    minimumPerSide,
    questionId,
  });
}

/** Reasons for the refunded markets among `marketIds`. A market the chain can't be read for is left out. */
async function refundReasons(target: PointsTarget, marketIds: readonly string[]): Promise<Map<string, RefundReason>> {
  const out = new Map<string, RefundReason>();
  await Promise.all([...new Set(marketIds)].map(async (marketId) => {
    const key = `${target.chainId}:${target.manager}:${marketId}`;
    const cached = reasonCache.get(key);
    if (cached) { out.set(marketId, cached); return; }
    const reason = await readRefundReason(target.chainId, target.manager, marketId).catch(() => null);
    if (!reason) return;
    if (reasonCache.size >= REASON_CACHE_LIMIT) reasonCache.clear();
    reasonCache.set(key, reason);
    out.set(marketId, reason);
  }));
  return out;
}

async function chainEvents(target: PointsTarget, wallet: string, since: Date): Promise<WalletNotification[]> {
  const rows = await database.query<EventRow>(
    `WITH staked AS (
       SELECT DISTINCT market_id FROM onchain_stats_events
        WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND wallet_address = $3
     )
     SELECT e.event_name, e.market_id::text, e.gross_amount::text AS amount, e.outcome, e.block_timestamp AS at, e.tx_hash, e.log_index,
            p.question
       FROM onchain_stats_events e
       LEFT JOIN LATERAL (SELECT question FROM market_proposals WHERE onchain_chain_id = $1 AND lower(onchain_manager_address) = $2
                            AND onchain_market_id = e.market_id::text LIMIT 1) p ON TRUE
      WHERE e.chain_id = $1 AND e.manager_address = $2 AND e.block_timestamp >= $4
        AND ((e.event_name IN ('Claimed', 'Refunded') AND e.wallet_address = $3)
          OR (e.event_name = 'MarketFinalized' AND e.market_id IN (SELECT market_id FROM staked)))
      ORDER BY e.block_timestamp DESC LIMIT ${LIMIT}`,
    [target.chainId, target.manager, wallet, since],
  );
  const refunded = rows.rows.filter((row) => row.event_name === "Refunded").map((row) => row.market_id);
  const reasons = refunded.length ? await refundReasons(target, refunded) : new Map<string, RefundReason>();
  return eventItems(rows.rows, target.chainId, target.decimals, reasons);
}

async function walletPoints(wallet: string, since: Date): Promise<WalletNotification[]> {
  const rows = await database.query<PointRow>(
    `SELECT event_type, to_char((created_at AT TIME ZONE 'Africa/Lagos')::date, 'YYYY-MM-DD') AS day,
            SUM(points)::text AS points, MAX(created_at) AS at
       FROM leaderboard_point_events
      WHERE lower(wallet_address::text) = $1 AND created_at >= $2 AND points > 0
      GROUP BY event_type, day ORDER BY at DESC LIMIT ${LIMIT}`,
    [wallet, since],
  );
  return pointItems(rows.rows, NETWORK.chainId);
}

/** The bell for one wallet: newest first, the last 30 days, at most 40 items. */
export async function walletNotifications(wallet: string, now = Date.now()): Promise<{ items: WalletNotification[] }> {
  const since = new Date(now - WINDOW_DAYS * 86_400_000);
  const targets = pointsTargets(EVM_CHAINS, NETWORK, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, getFeeTokenDecimals());
  const safe = <T>(work: Promise<T[]>) => work.catch(() => [] as T[]);
  const lists = await Promise.all([...targets.map((target) => safe(chainEvents(target, wallet, since))), safe(walletPoints(wallet, since))]);
  const items = lists.flat().sort((a, b) => b.at.localeCompare(a.at)).slice(0, LIMIT);
  return { items };
}
