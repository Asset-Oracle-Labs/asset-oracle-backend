import { database } from "../config/database.js";
import { getPointsLeaderboard } from "./pointsStore.js";
import { referralExclusion, refreshKnownValidators } from "./referralEligibility.js";
import { shareCodeOf, withUsernames } from "./profileStore.js";

/**
 * The public points, referral and total leaderboards, shared by /api/referrals and the MCP server so both rank the
 * same way. Team wallets (owner, validators, market creators, Support admins, and anyone who has voted as a validator
 * on-chain) never appear; ranks close up, and the top 100 are kept. Each row carries the wallet's username (null until
 * it sets one), which the site shows in place of the address.
 */
export function withoutTeamWallets<T extends { wallet: string; rank: number }>(rows: T[]): T[] {
  return rows.filter((row) => referralExclusion(row.wallet) === null).slice(0, 100).map((row, index) => ({ ...row, rank: index + 1 }));
}

/** Points board: all-time, or one season (YYYY-MM, Lagos time). */
export async function pointsLeaderboard(season?: string) {
  await refreshKnownValidators();
  return withUsernames(withoutTeamWallets(await getPointsLeaderboard(150, season)));
}

export async function referralLeaderboard() {
  await refreshKnownValidators();
  const result = await database.query<{ wallet: string; referrals: string; points: string }>(
    `SELECT lower(a.referrer_wallet::text) AS wallet, COUNT(*)::text AS referrals,
            COALESCE(SUM(p.points), 0)::text AS points
     FROM referral_attributions a
     LEFT JOIN leaderboard_point_events p
       ON p.event_type IN ('QUALIFIED_REFERRAL', 'REFERRAL_SETTLED', 'REFERRAL_REAL', 'REFERRAL_TENTH')
      AND p.event_key = 'referral:' || lower(a.invited_wallet::text)
      AND lower(p.wallet_address::text) = lower(a.referrer_wallet::text)
     WHERE a.status = 'QUALIFIED'
     GROUP BY lower(a.referrer_wallet::text)
     ORDER BY COUNT(*) DESC, COALESCE(SUM(p.points), 0) DESC, lower(a.referrer_wallet::text) ASC
     LIMIT 150`
  );
  return withUsernames(withoutTeamWallets(result.rows.map((row) => ({
    rank: 0, wallet: row.wallet, referrals: Number(row.referrals), referralPoints: Number(row.points),
  }))));
}

export async function totalLeaderboard() {
  await refreshKnownValidators();
  const result = await database.query<{ wallet: string; referrals: string; referral_points: string; activity_points: string; total_points: string }>(
    `WITH qualified_referrals AS (
       SELECT lower(referrer_wallet::text) AS wallet, COUNT(*)::text AS referrals FROM referral_attributions WHERE status = 'QUALIFIED' GROUP BY lower(referrer_wallet::text)
     ), points AS (
       SELECT lower(wallet_address::text) AS wallet, SUM(points) FILTER (WHERE event_type IN ('QUALIFIED_REFERRAL', 'REFERRAL_SETTLED', 'REFERRAL_REAL', 'REFERRAL_TENTH'))::text AS referral_points,
              SUM(points) FILTER (WHERE event_type NOT IN ('QUALIFIED_REFERRAL', 'REFERRAL_SETTLED', 'REFERRAL_REAL', 'REFERRAL_TENTH'))::text AS activity_points, SUM(points)::text AS total_points
       FROM leaderboard_point_events GROUP BY lower(wallet_address::text)
     ), wallets AS (SELECT wallet FROM points UNION SELECT wallet FROM qualified_referrals)
     SELECT w.wallet, COALESCE(r.referrals, '0') AS referrals, COALESCE(p.referral_points, '0') AS referral_points,
            COALESCE(p.activity_points, '0') AS activity_points, COALESCE(p.total_points, '0') AS total_points
     FROM wallets w LEFT JOIN qualified_referrals r ON r.wallet = w.wallet LEFT JOIN points p ON p.wallet = w.wallet
     ORDER BY COALESCE(p.total_points::bigint, 0) DESC, COALESCE(r.referrals::bigint, 0) DESC, w.wallet ASC LIMIT 150`
  );
  return withUsernames(withoutTeamWallets(result.rows.map((row) => ({
    rank: 0, wallet: row.wallet, referrals: Number(row.referrals), referralPoints: Number(row.referral_points),
    activityPoints: Number(row.activity_points), totalPoints: Number(row.total_points),
  }))));
}

/**
 * A wallet's shareable referral code (its personal code such as CHIDI, else its original link code), or null.
 * Team wallets have none. Public: the code is meant to be shared.
 */
export async function referralCodeOf(wallet: string): Promise<string | null> {
  if (referralExclusion(wallet)) return null;
  return shareCodeOf(wallet);
}
