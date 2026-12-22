import { database } from "../config/database.js";
import type { PoolClient } from "pg";
import { isTeamWallet } from "./referralEligibility.js";

export type PointEventType = "QUALIFIED_PAID_SUBMISSION" | "MARKET_PARTICIPATION" | "QUALIFIED_REFERRAL";

/**
 * Points v2 (see pointsEngine.ts): points come when a market settles (half when it is refunded), plus streaks, referrals whose first prediction
 * settled, validator votes that matched the result, the holder booster, and owner adjustments (which may be negative).
 * MARKET_PARTICIPATION and QUALIFIED_REFERRAL are the old rules: points already earned under them are kept.
 */
export const ALL_POINT_EVENT_TYPES = [
  "QUALIFIED_PAID_SUBMISSION", "MARKET_PARTICIPATION", "QUALIFIED_REFERRAL",
  "MARKET_SETTLED", "MARKET_REFUNDED", "STREAK", "REFERRAL_SETTLED", "VALIDATOR_VOTE", "HOLDER_BOOST", "QUICK_ROUND", "ADJUSTMENT",
  "TESTNET_CARRYOVER", "AMBASSADOR_BOOST", "REFERRAL_REAL", "REFERRAL_TENTH", "JOIN_BONUS", "CONTENT_APPROVED", "MAKER_FILL",
] as const;
const EVENT_TYPE_LIST = ALL_POINT_EVENT_TYPES.map((type) => `'${type}'`).join(", ");

/**
 * Points that count all-time (and so toward the tier) but never toward a season board: testnet points carried over
 * to mainnet (services/testnetCarryover.ts), so every mainnet season starts at zero for everyone.
 */
export const SEASON_EXCLUDED_TYPES = ["TESTNET_CARRYOVER"] as const;
const SEASON_EXCLUDED_LIST = SEASON_EXCLUDED_TYPES.map((type) => `'${type}'`).join(", ");

/** Tiers by all-time points; each keeps the perks below it. */
export const TIERS = [
  { name: "Diamond", min: 20_000 }, { name: "Gold", min: 5_000 }, { name: "Silver", min: 1_000 }, { name: "Bronze", min: 100 },
] as const;

/** Pure: the tier for an all-time total, and the next tier with the points still needed. */
export function tierFor(total: number): { tier: string | null; next: string | null; pointsToNext: number | null } {
  const index = TIERS.findIndex((tier) => total >= tier.min);
  const tier = index === -1 ? null : TIERS[index].name;
  const nextTier = index === -1 ? TIERS[TIERS.length - 1] : index > 0 ? TIERS[index - 1] : null;
  return { tier, next: nextTier?.name ?? null, pointsToNext: nextTier ? nextTier.min - total : null };
}

/** Pure: the season (calendar month, Lagos time) a moment falls in: "2026-12". */
export function seasonOf(at: Date | number): string {
  return new Date(new Date(at).getTime() + 3_600_000).toISOString().slice(0, 7);
}
export type PointAwardInput = {
  walletAddress: string;
  eventType: PointEventType;
  eventKey: string;
  points: number;
  metadata?: Record<string, unknown>;
};
export type PointAwardResult = { awarded: boolean; points: number; totalPoints: number };

const expectedPoints: Record<PointEventType, number> = {
  QUALIFIED_PAID_SUBMISSION: 50,
  MARKET_PARTICIPATION: 10,
  QUALIFIED_REFERRAL: 5,
};

export async function initializePointsStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS leaderboard_point_events (
      id BIGSERIAL PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_key TEXT NOT NULL,
      points INTEGER NOT NULL CHECK (points > 0),
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (event_type, event_key)
    )
  `);
  // Migrate away from the legacy event that awarded points on proposal submission.
  // Submission is not proof of payment or successful on-chain publication.
  await database.query(`
    ALTER TABLE leaderboard_point_events
    DROP CONSTRAINT IF EXISTS leaderboard_point_events_event_type_check
  `);
  await database.query(`
    DELETE FROM leaderboard_point_events
    WHERE event_type = 'MARKET_PROPOSAL_SUBMITTED'
  `);
  await database.query(`
    ALTER TABLE leaderboard_point_events
    ADD CONSTRAINT leaderboard_point_events_event_type_check
    CHECK (event_type IN (${EVENT_TYPE_LIST}))
  `);
  // Owner adjustments may remove points (negative); every other event adds them.
  await database.query("ALTER TABLE leaderboard_point_events DROP CONSTRAINT IF EXISTS leaderboard_point_events_points_check");
  await database.query(`ALTER TABLE leaderboard_point_events ADD CONSTRAINT leaderboard_point_events_points_check
    CHECK (points <> 0 AND (points > 0 OR event_type = 'ADJUSTMENT'))`);
  await database.query(`
    CREATE INDEX IF NOT EXISTS leaderboard_point_events_created_idx
    ON leaderboard_point_events (created_at)
  `);
  await database.query(`
    CREATE INDEX IF NOT EXISTS leaderboard_point_events_wallet_idx
    ON leaderboard_point_events (lower(wallet_address::text))
  `);
  // Backfill qualified referrals; pending and flagged referrals earn no points.
  await database.query(`
    INSERT INTO leaderboard_point_events (wallet_address, event_type, event_key, points, metadata)
    SELECT lower(referrer_wallet::text), 'QUALIFIED_REFERRAL', 'referral:' || lower(invited_wallet::text), 5,
           jsonb_build_object('invitedWallet', lower(invited_wallet::text), 'backfilled', true)
    FROM referral_attributions
    WHERE status = 'QUALIFIED'
      AND referrer_wallet ~* '^0x[a-f0-9]{40}$'
      AND invited_wallet ~* '^0x[a-f0-9]{40}$'
    ON CONFLICT (event_type, event_key) DO NOTHING
  `);
}

export async function awardLeaderboardPoints(input: PointAwardInput, client?: PoolClient): Promise<PointAwardResult> {
  const executor = client ?? database;
  const walletAddress = input.walletAddress.trim().toLowerCase();
  const eventKey = input.eventKey.trim();
  if (!/^0x[a-f0-9]{40}$/.test(walletAddress)) throw new Error("A valid normalized EVM wallet address is required.");
  if (!eventKey || eventKey.length > 256) throw new Error("A non-empty event key of at most 256 characters is required.");
  if (input.points !== expectedPoints[input.eventType]) throw new Error("Point value does not match the configured policy for this event type.");
  if (input.eventType === "QUALIFIED_PAID_SUBMISSION") {
    const metadata = input.metadata ?? {};
    const paymentTxHash = typeof metadata.paymentTxHash === "string" ? metadata.paymentTxHash : "";
    const publicationTxHash = typeof metadata.publicationTxHash === "string" ? metadata.publicationTxHash : "";
    if (metadata.paidSubmissionVerified !== true ||
        !/^0x[0-9a-fA-F]{64}$/.test(paymentTxHash) ||
        !/^0x[0-9a-fA-F]{64}$/.test(publicationTxHash)) {
      throw new Error("Paid-submission points require verified payment and publication transaction hashes.");
    }
  }
  // Team wallets never earn points.
  if (isTeamWallet(walletAddress)) return { awarded: false, points: 0, totalPoints: 0 };
  const inserted = await executor.query<{ points: number }>(
    `INSERT INTO leaderboard_point_events (wallet_address, event_type, event_key, points, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (event_type, event_key) DO NOTHING
     RETURNING points`,
    [walletAddress, input.eventType, eventKey, input.points, JSON.stringify(input.metadata ?? {})],
  );
  const awarded = (inserted.rowCount ?? inserted.rows.length) > 0;
  if (!awarded) {
    const existing = await executor.query<{ wallet_address: string; points: number }>(
      "SELECT wallet_address, points FROM leaderboard_point_events WHERE event_type = $1 AND event_key = $2",
      [input.eventType, eventKey],
    );
    if (!existing.rows[0]) throw new Error("Unable to confirm the idempotent points event.");
    if (existing.rows[0].wallet_address.toLowerCase() !== walletAddress || Number(existing.rows[0].points) !== input.points) {
      throw new Error("The event key is already associated with a different points award.");
    }
  }
  const total = await executor.query<{ total_points: string }>(
    "SELECT COALESCE(SUM(points), 0)::text AS total_points FROM leaderboard_point_events WHERE lower(wallet_address::text) = $1",
    [walletAddress],
  );
  return { awarded, points: awarded ? input.points : 0, totalPoints: Number(total.rows[0]?.total_points ?? 0) };
}

export async function getPointsLeaderboard(limit = 100, season?: string): Promise<Array<{ rank: number; wallet: string; points: number }>> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const bySeason = typeof season === "string" && /^\d{4}-\d{2}$/.test(season);
  const result = await database.query<{ wallet: string; points: string }>(
    `SELECT lower(wallet_address::text) AS wallet, SUM(points)::text AS points
     FROM leaderboard_point_events
     ${bySeason ? `WHERE to_char(created_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') = $2 AND event_type NOT IN (${SEASON_EXCLUDED_LIST})` : ""}
     GROUP BY lower(wallet_address::text)
     HAVING SUM(points) > 0
     ORDER BY SUM(points) DESC, lower(wallet_address::text) ASC
     LIMIT $1`,
    bySeason ? [safeLimit, season] : [safeLimit],
  );
  return result.rows.map((row, index) => ({ rank: index + 1, wallet: row.wallet, points: Number(row.points) }));
}

export type PointsSummary = {
  wallet: string; allTime: number; season: string; seasonPoints: number;
  tier: string | null; nextTier: string | null; pointsToNext: number | null;
  byType: Record<string, number>; boosted: boolean | null;
  /** Owner, validator, market creator or Support admin wallet: never earns points. */
  teamWallet: boolean;
};

/** One wallet's points: all-time, this season, tier, and points per kind of activity. */
export async function getPointsSummary(wallet: string, now = Date.now()): Promise<PointsSummary> {
  const address = wallet.trim().toLowerCase();
  const season = seasonOf(now);
  if (isTeamWallet(address)) {
    const tier = tierFor(0);
    return { wallet: address, allTime: 0, season, seasonPoints: 0, tier: tier.tier, nextTier: tier.next, pointsToNext: tier.pointsToNext, byType: {}, boosted: null, teamWallet: true };
  }
  const rows = await database.query<{ event_type: string; all_time: string; this_season: string }>(
    `SELECT event_type, SUM(points)::text AS all_time,
            COALESCE(SUM(points) FILTER (WHERE to_char(created_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') = $2
                                           AND event_type NOT IN (${SEASON_EXCLUDED_LIST})), 0)::text AS this_season
       FROM leaderboard_point_events WHERE lower(wallet_address::text) = $1 GROUP BY event_type`,
    [address, season],
  );
  const byType: Record<string, number> = {};
  let allTime = 0;
  let seasonPoints = 0;
  for (const row of rows.rows) {
    byType[row.event_type] = Number(row.all_time);
    allTime += Number(row.all_time);
    seasonPoints += Number(row.this_season);
  }
  const lastBoost = await database.query<{ boosted: boolean }>(
    "SELECT boosted FROM points_boost_checks WHERE lower(wallet_address::text) = $1 ORDER BY checked_at DESC LIMIT 1",
    [address],
  ).catch(() => ({ rows: [] as Array<{ boosted: boolean }> }));
  const tier = tierFor(Math.max(0, allTime));
  return {
    wallet: address, allTime, season, seasonPoints, tier: tier.tier, nextTier: tier.next, pointsToNext: tier.pointsToNext,
    byType, boosted: lastBoost.rows[0]?.boosted ?? null, teamWallet: false,
  };
}
