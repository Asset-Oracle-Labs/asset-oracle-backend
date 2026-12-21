import { getAddress, isAddress } from "viem";
import { database } from "../config/database.js";
import { ensureSchema } from "./schemaSetup.js";
import { referralExclusion } from "./referralEligibility.js";

/**
 * Ambassadors (owner's request, 21 Dec 2026). The owner picks a small group of wallets on the admin page. Each gets an
 * "Ambassador" tag on the leaderboards, an Ambassador badge on their stats profile, and, when the owner sets one, a
 * points boost: an AMBASSADOR_BOOST event worth a percentage of each points award they earn (pointsEngine.ts), inside
 * the usual 500 a day. There is no money in this: the programme's guide covers rewards. The owner sees each
 * ambassador's referrals (verified, pending, flagged, and active in the last 30 days) to judge them each month.
 *
 * Team wallets (owner, validators, market creators, Support admins) can't be ambassadors, because they never earn
 * points or referrals. The owner's note (an X or Telegram handle, a name) is kept for the admin page only; the public
 * list gives wallets alone.
 */

export const MAX_BOOST_PERCENT = 100;
export const LABEL_MAX = 40;
export const ACTIVE_DAYS = 30;

async function createTables(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS ambassadors (
      wallet TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      added_by TEXT NOT NULL,
      added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      removed_by TEXT,
      removed_at TIMESTAMPTZ
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS ambassador_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS ambassador_boost_checks (
      event_id BIGINT PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
}

export const ensureAmbassadorTables = () => ensureSchema("ambassadors", createTables);

/** Pure: the owner's note, tidied: single spaces, at most 40 characters, letters, digits and @ _ . - only. */
export function cleanLabel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[^\p{L}\p{N}@_.\- ]/gu, "").replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
}

/** Pure: a boost percentage from the admin page: a whole number from 0 (off) to 100. Throws otherwise. */
export function parseBoostPercent(raw: unknown): number {
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_BOOST_PERCENT) {
    throw new Error(`The boost must be a whole number from 0 to ${MAX_BOOST_PERCENT}.`);
  }
  return value;
}

/** Pure: the extra points an ambassador gets on one award. Rounds down, so a small award can add nothing. */
export function ambassadorBoostPoints(basePoints: number, percent: number): number {
  if (!(basePoints > 0) || !(percent > 0)) return 0;
  return Math.floor((basePoints * Math.min(percent, MAX_BOOST_PERCENT)) / 100);
}

/** Pure: why a wallet can't be made an ambassador, or null when it can. */
export function ambassadorExclusion(address: string): string | null {
  if (!isAddress(address)) return "Enter a valid wallet address.";
  return referralExclusion(address) ? "Team wallets (owner, validators, market creators, Support admins) can't be ambassadors." : null;
}

let cache: { at: number; wallets: Set<string> } | null = null;

/** Active ambassador wallets, lower case. Cached for a minute; a change on the admin page clears it. */
export async function activeAmbassadors(now = Date.now()): Promise<Set<string>> {
  if (cache && now - cache.at < 60_000) return cache.wallets;
  await ensureAmbassadorTables();
  const rows = await database.query<{ wallet: string }>("SELECT wallet FROM ambassadors WHERE active ORDER BY added_at, wallet");
  cache = { at: now, wallets: new Set(rows.rows.map((row) => row.wallet)) };
  return cache.wallets;
}

export async function isAmbassador(wallet: string): Promise<boolean> {
  if (!isAddress(wallet)) return false;
  return (await activeAmbassadors()).has(wallet.toLowerCase());
}

/** The boost percentage (0 = off) and when it was last set; awards before that time are never boosted. */
export async function boostSetting(): Promise<{ percent: number; since: Date | null }> {
  await ensureAmbassadorTables();
  const row = await database.query<{ value: string; updated_at: Date }>("SELECT value, updated_at FROM ambassador_settings WHERE key = 'boost_percent'");
  const percent = Number(row.rows[0]?.value ?? 0);
  return { percent: Number.isInteger(percent) && percent >= 0 ? Math.min(percent, MAX_BOOST_PERCENT) : 0, since: row.rows[0]?.updated_at ?? null };
}

export async function setBoostPercent(raw: unknown, by: string): Promise<number> {
  const percent = parseBoostPercent(raw);
  await ensureAmbassadorTables();
  await database.query(
    `INSERT INTO ambassador_settings (key, value, updated_by) VALUES ('boost_percent', $1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [String(percent), by.toLowerCase()],
  );
  return percent;
}

/** Owner: make a wallet an ambassador (again), with an optional note. Throws with a message for the admin page. */
export async function addAmbassador(input: { wallet: string; label?: unknown; by: string }): Promise<void> {
  const excluded = ambassadorExclusion(input.wallet);
  if (excluded) throw new Error(excluded);
  await ensureAmbassadorTables();
  await database.query(
    `INSERT INTO ambassadors (wallet, label, active, added_by) VALUES ($1, $2, TRUE, $3)
     ON CONFLICT (wallet) DO UPDATE SET label = EXCLUDED.label, added_by = EXCLUDED.added_by,
       added_at = CASE WHEN ambassadors.active THEN ambassadors.added_at ELSE NOW() END,
       active = TRUE, removed_by = NULL, removed_at = NULL`,
    [getAddress(input.wallet).toLowerCase(), cleanLabel(input.label), input.by.toLowerCase()],
  );
  cache = null;
}

/** Owner: switch the tag and boost off. The record stays, so the history of who was an ambassador is kept. */
export async function removeAmbassador(input: { wallet: string; by: string }): Promise<boolean> {
  if (!isAddress(input.wallet)) throw new Error("Enter a valid wallet address.");
  await ensureAmbassadorTables();
  const updated = await database.query(
    "UPDATE ambassadors SET active = FALSE, removed_by = $2, removed_at = NOW() WHERE wallet = $1 AND active",
    [input.wallet.toLowerCase(), input.by.toLowerCase()],
  );
  cache = null;
  return (updated.rowCount ?? 0) > 0;
}

export type AmbassadorRow = {
  wallet: string; label: string; addedAt: string;
  verifiedReferrals: number; verifiedThisMonth: number; pendingReferrals: number; flaggedReferrals: number;
  activeReferred: number; referralPoints: number; seasonPoints: number; boostPoints: number;
};

/** Pure: a database row into the admin page's shape. */
export function toAmbassadorRow(row: Record<string, unknown>): AmbassadorRow {
  const n = (value: unknown) => Number(value ?? 0) || 0;
  return {
    wallet: String(row.wallet), label: String(row.label ?? ""), addedAt: new Date(row.added_at as string).toISOString(),
    verifiedReferrals: n(row.verified), verifiedThisMonth: n(row.verified_month), pendingReferrals: n(row.pending),
    flaggedReferrals: n(row.flagged), activeReferred: n(row.active_referred), referralPoints: n(row.referral_points),
    seasonPoints: n(row.season_points), boostPoints: n(row.boost_points),
  };
}

/**
 * Owner: every active ambassador with their referrals. "Active referred" counts verified referrals that staked on a
 * market (any chain) in the last 30 days. This month and season points follow the
 * calendar month, Lagos time, like the season board.
 */
export async function ambassadorReport(): Promise<AmbassadorRow[]> {
  await ensureAmbassadorTables();
  const rows = await database.query(
    `WITH month AS (SELECT to_char(NOW() AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') AS key),
     recent AS (
       SELECT DISTINCT lower(wallet_address::text) AS wallet FROM onchain_stats_events
        WHERE event_name = 'Staked' AND wallet_address IS NOT NULL AND block_timestamp >= NOW() - ($1::int * INTERVAL '1 day')
     )
     SELECT a.wallet, a.label, a.added_at,
       (SELECT COUNT(*) FROM referral_attributions r WHERE lower(r.referrer_wallet) = a.wallet AND r.status = 'QUALIFIED') AS verified,
       (SELECT COUNT(*) FROM referral_attributions r, month m WHERE lower(r.referrer_wallet) = a.wallet AND r.status = 'QUALIFIED'
          AND to_char(r.qualified_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') = m.key) AS verified_month,
       (SELECT COUNT(*) FROM referral_attributions r WHERE lower(r.referrer_wallet) = a.wallet AND r.status = 'PENDING_PREDICTION') AS pending,
       (SELECT COUNT(*) FROM referral_attributions r WHERE lower(r.referrer_wallet) = a.wallet AND r.status = 'FLAGGED') AS flagged,
       (SELECT COUNT(*) FROM referral_attributions r JOIN recent ON recent.wallet = lower(r.invited_wallet)
          WHERE lower(r.referrer_wallet) = a.wallet AND r.status = 'QUALIFIED') AS active_referred,
       (SELECT COALESCE(SUM(p.points), 0) FROM leaderboard_point_events p WHERE lower(p.wallet_address) = a.wallet
          AND p.event_type IN ('QUALIFIED_REFERRAL', 'REFERRAL_SETTLED', 'REFERRAL_REAL', 'REFERRAL_TENTH')) AS referral_points,
       (SELECT COALESCE(SUM(p.points), 0) FROM leaderboard_point_events p, month m WHERE lower(p.wallet_address) = a.wallet
          AND to_char(p.created_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') = m.key AND p.event_type <> 'TESTNET_CARRYOVER') AS season_points,
       (SELECT COALESCE(SUM(p.points), 0) FROM leaderboard_point_events p WHERE lower(p.wallet_address) = a.wallet
          AND p.event_type = 'AMBASSADOR_BOOST') AS boost_points
     FROM ambassadors a WHERE a.active
     ORDER BY verified DESC, a.added_at, a.wallet`,
    [ACTIVE_DAYS],
  );
  return rows.rows.map(toAmbassadorRow);
}

export type ReferredUser = { wallet: string; status: string; joinedAt: string; verifiedAt: string | null; lastPredictionAt: string | null; active: boolean };

/** Owner: the wallets one ambassador brought, newest first, with when each last made a prediction. */
export async function referredUsers(ambassador: string, now = Date.now()): Promise<ReferredUser[]> {
  if (!isAddress(ambassador)) throw new Error("Enter a valid wallet address.");
  const rows = await database.query<{ wallet: string; status: string; attributed_at: Date; qualified_at: Date | null; last_at: Date | null }>(
    `SELECT lower(r.invited_wallet) AS wallet, r.status, r.attributed_at, r.qualified_at,
            (SELECT MAX(e.block_timestamp) FROM onchain_stats_events e
              WHERE e.event_name = 'Staked' AND lower(e.wallet_address::text) = lower(r.invited_wallet)) AS last_at
       FROM referral_attributions r WHERE lower(r.referrer_wallet) = $1
      ORDER BY r.attributed_at DESC LIMIT 500`,
    [ambassador.toLowerCase()],
  );
  return rows.rows.map((row) => toReferredUser(row, now));
}

/** Pure: a referred wallet's row. Active means verified and a prediction in the last 30 days. */
export function toReferredUser(row: { wallet: string; status: string; attributed_at: Date | string; qualified_at: Date | string | null; last_at: Date | string | null }, now: number): ReferredUser {
  const last = row.last_at ? new Date(row.last_at) : null;
  return {
    wallet: row.wallet,
    status: row.status,
    joinedAt: new Date(row.attributed_at).toISOString(),
    verifiedAt: row.qualified_at ? new Date(row.qualified_at).toISOString() : null,
    lastPredictionAt: last ? last.toISOString() : null,
    active: row.status === "QUALIFIED" && last !== null && now - last.getTime() <= ACTIVE_DAYS * 86_400_000,
  };
}

/** For tests only. */
export function clearAmbassadorCacheForTest(): void {
  cache = null;
}
