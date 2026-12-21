import { getAddress, isAddress } from "viem";
import { database } from "../config/database.js";
import { ensureSchema } from "./schemaSetup.js";
import { addAmbassador, ensureAmbassadorTables, removeAmbassador } from "./ambassadors.js";
import { referralExclusion } from "./referralEligibility.js";
import { adjustPoints } from "./pointsEngine.js";
import {
  APPLICATION_QUESTIONS, CONTENT_POINTS_MAX, HOLD_DAYS, JOIN_BONUS_POINTS, REFERRAL_POINTS, TENTH_PREDICTION_POINTS, TRIAL_TARGET,
  buildRewardTree, cleanApplication, cleanContentSubmission, evaluateMonth, lagosMonth, levelFor, levelShareBps, monthStart,
  potShareOf, pointsReleased, previousMonth, reapplyAt, realUserAt, referralState, shareForStake, shareOf, tenthPredictionAt,
  tradingFeeOf, trialEndsAt, weekIdOf, weekStart, MONTHLY_TARGET, type ApplicationAnswers, type ReferralState,
} from "./rewardsRules.js";

/**
 * Creator, ambassador and affiliate rewards (agreed by the founder on 21 Dec 2026). Rules are in rewardsRules.ts.
 *
 * - Applications: a connected wallet applies on the site; the owner approves or declines on the admin page. Approved
 *   wallets get the Ambassador tag (ambassadors.ts) and a 30-day trial (points only, 10 real users to pass). Declined
 *   wallets can apply again after 30 days.
 * - Levels: each month's level comes from the real users brought the month before (Bronze 15, Silver 40, Gold 100).
 *   Two missed months in a row end the place.
 * - Referral points: 20 to the referrer once the referral is a real user and the 14-day hold has passed, 10 more at
 *   the referral's 10th prediction, 50 to the new user when they become a real user. A flag cancels held points.
 * - Weekly earnings: for every market whose trading fees were released in a week, each stake by a real, unflagged
 *   referral pays its referrer the level share (ambassador) or 10% for 6 months (affiliate, from mainnet launch) of
 *   that stake's trading fee. Posting to the rewards pot (mainnet) happens only when REWARDS_POSTING_ENABLED=true.
 *
 * Nothing here pays money by itself: the pot pays, and only claims by each earner's own wallet.
 */

const DAY_MS = 86_400_000;

async function createTables(): Promise<void> {
  await ensureAmbassadorTables();
  await database.query("ALTER TABLE ambassadors ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ");
  await database.query("ALTER TABLE ambassadors ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ");
  // TRIAL (30 days, points only) or ACTIVE (levels). NULL on rows made before the programme; they start a trial.
  await database.query("ALTER TABLE ambassadors ADD COLUMN IF NOT EXISTS programme_status TEXT");
  await database.query("ALTER TABLE ambassadors ADD COLUMN IF NOT EXISTS missed_months INTEGER NOT NULL DEFAULT 0");
  await database.query("ALTER TABLE ambassadors ADD COLUMN IF NOT EXISTS evaluated_month TEXT");
  await database.query("ALTER TABLE ambassadors ADD COLUMN IF NOT EXISTS removed_reason TEXT");
  await database.query(`
    CREATE TABLE IF NOT EXISTS ambassador_applications (
      wallet TEXT PRIMARY KEY,
      answers JSONB NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'DECLINED')),
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ,
      decided_by TEXT
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS ambassador_levels (
      wallet TEXT NOT NULL,
      month TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('BRONZE', 'SILVER', 'GOLD')),
      real_users_before INTEGER NOT NULL DEFAULT 0,
      missed_months INTEGER NOT NULL DEFAULT 0,
      set_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (wallet, month)
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS referral_progress (
      invited_wallet TEXT PRIMARY KEY,
      referrer_wallet TEXT NOT NULL,
      predictions INTEGER NOT NULL DEFAULT 0,
      real_at TIMESTAMPTZ,
      tenth_at TIMESTAMPTZ,
      last_stake_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS referral_progress_referrer_idx ON referral_progress (referrer_wallet, real_at)");
  await database.query("ALTER TABLE referral_attributions ADD COLUMN IF NOT EXISTS flag_reason TEXT");
  await database.query(`
    CREATE TABLE IF NOT EXISTS ambassador_content (
      id BIGSERIAL PRIMARY KEY,
      wallet TEXT NOT NULL,
      url TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'DECLINED')),
      points INTEGER NOT NULL DEFAULT 0,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ,
      decided_by TEXT
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS rewards_weeks (
      chain_id INTEGER NOT NULL,
      week_id NUMERIC(20, 0) NOT NULL,
      week_start TIMESTAMPTZ NOT NULL,
      manager_address TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('CALCULATED', 'POSTED', 'EMPTY', 'FAILED')),
      root TEXT,
      total NUMERIC(78, 0) NOT NULL DEFAULT 0,
      pot_inflow NUMERIC(78, 0) NOT NULL DEFAULT 0,
      earners INTEGER NOT NULL DEFAULT 0,
      posted_tx TEXT,
      returned_tx TEXT,
      error TEXT,
      calculated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      posted_at TIMESTAMPTZ,
      PRIMARY KEY (chain_id, week_id)
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS rewards_earnings (
      chain_id INTEGER NOT NULL,
      week_id NUMERIC(20, 0) NOT NULL,
      wallet TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('AMBASSADOR', 'AFFILIATE', 'BOTH')),
      amount NUMERIC(78, 0) NOT NULL,
      proof JSONB NOT NULL DEFAULT '[]'::jsonb,
      by_referral JSONB NOT NULL DEFAULT '{}'::jsonb,
      PRIMARY KEY (chain_id, week_id, wallet)
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS rewards_earnings_wallet_idx ON rewards_earnings (wallet)");
  // Ambassadors made by hand before the programme start a trial now, under the same rules as everyone else.
  await database.query(
    `UPDATE ambassadors SET approved_at = COALESCE(approved_at, NOW()), trial_ends_at = COALESCE(trial_ends_at, NOW() + INTERVAL '30 days'),
       programme_status = 'TRIAL' WHERE active AND programme_status IS NULL`,
  );
}

export const ensureRewardsTables = () => ensureSchema("rewards-programme", createTables);

export class RewardsError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ----- Applications -----

export type ApplicationStatus =
  | { state: "NONE" }
  | { state: "PENDING"; submittedAt: string }
  | { state: "DECLINED"; decidedAt: string; canApplyAgainAt: string }
  | { state: "AMBASSADOR" };

export async function applicationStatus(wallet: string, now = Date.now()): Promise<ApplicationStatus> {
  await ensureRewardsTables();
  const address = wallet.toLowerCase();
  const amb = await database.query("SELECT 1 FROM ambassadors WHERE wallet = $1 AND active", [address]);
  if (amb.rowCount) return { state: "AMBASSADOR" };
  const row = (await database.query<{ status: string; submitted_at: Date; decided_at: Date | null }>(
    "SELECT status, submitted_at, decided_at FROM ambassador_applications WHERE wallet = $1", [address],
  )).rows[0];
  if (!row) return { state: "NONE" };
  if (row.status === "PENDING") return { state: "PENDING", submittedAt: new Date(row.submitted_at).toISOString() };
  if (row.status === "DECLINED" && row.decided_at && reapplyAt(new Date(row.decided_at)).getTime() > now) {
    return { state: "DECLINED", decidedAt: new Date(row.decided_at).toISOString(), canApplyAgainAt: reapplyAt(new Date(row.decided_at)).toISOString() };
  }
  return { state: "NONE" };
}

export async function submitApplication(wallet: string, raw: unknown, now = Date.now()): Promise<void> {
  if (!isAddress(wallet)) throw new RewardsError(400, "A valid wallet address is required.");
  if (referralExclusion(wallet)) throw new RewardsError(403, "Team wallets can't apply to be ambassadors.");
  const status = await applicationStatus(wallet, now);
  if (status.state === "AMBASSADOR") throw new RewardsError(409, "You're already an ambassador.");
  if (status.state === "PENDING") throw new RewardsError(409, "Your application is under review.");
  if (status.state === "DECLINED") throw new RewardsError(409, `You can apply again from ${status.canApplyAgainAt.slice(0, 10)}.`);
  const cleaned = cleanApplication(raw);
  if ("error" in cleaned) throw new RewardsError(400, cleaned.error);
  await database.query(
    `INSERT INTO ambassador_applications (wallet, answers, status, submitted_at, decided_at, decided_by)
     VALUES ($1, $2::jsonb, 'PENDING', NOW(), NULL, NULL)
     ON CONFLICT (wallet) DO UPDATE SET answers = EXCLUDED.answers, status = 'PENDING', submitted_at = NOW(), decided_at = NULL, decided_by = NULL`,
    [wallet.toLowerCase(), JSON.stringify(cleaned.answers)],
  );
}

export type ApplicationRow = {
  wallet: string; username: string | null; status: string; submittedAt: string; decidedAt: string | null;
  answers: ApplicationAnswers; activity: { predictions: number; firstPredictionAt: string | null; lastPredictionAt: string | null; points: number; verifiedReferrals: number };
};

/** Owner: applications (pending first), with the answers, username and the wallet's activity on Asset Oracle. */
export async function listApplications(): Promise<ApplicationRow[]> {
  await ensureRewardsTables();
  const rows = await database.query<Record<string, unknown>>(
    `SELECT a.wallet, a.status, a.submitted_at, a.decided_at, a.answers, p.username,
       (SELECT COUNT(*) FROM onchain_stats_events e WHERE e.event_name = 'Staked' AND lower(e.wallet_address::text) = a.wallet) AS predictions,
       (SELECT MIN(e.block_timestamp) FROM onchain_stats_events e WHERE e.event_name = 'Staked' AND lower(e.wallet_address::text) = a.wallet) AS first_at,
       (SELECT MAX(e.block_timestamp) FROM onchain_stats_events e WHERE e.event_name = 'Staked' AND lower(e.wallet_address::text) = a.wallet) AS last_at,
       (SELECT COALESCE(SUM(l.points), 0) FROM leaderboard_point_events l WHERE lower(l.wallet_address::text) = a.wallet) AS points,
       (SELECT COUNT(*) FROM referral_attributions r WHERE lower(r.referrer_wallet) = a.wallet AND r.status = 'QUALIFIED') AS referrals
     FROM ambassador_applications a LEFT JOIN wallet_profiles p ON p.wallet = a.wallet
     ORDER BY (a.status = 'PENDING') DESC, a.submitted_at DESC LIMIT 300`,
  );
  const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
  return rows.rows.map((row) => ({
    wallet: String(row.wallet), username: (row.username as string | null) ?? null, status: String(row.status),
    submittedAt: iso(row.submitted_at)!, decidedAt: iso(row.decided_at), answers: row.answers as ApplicationAnswers,
    activity: {
      predictions: Number(row.predictions ?? 0), firstPredictionAt: iso(row.first_at), lastPredictionAt: iso(row.last_at),
      points: Number(row.points ?? 0), verifiedReferrals: Number(row.referrals ?? 0),
    },
  }));
}

/** Owner: approve (tag, badge, dashboard and a 30-day trial) or decline (can apply again after 30 days). */
export async function decideApplication(input: { wallet: string; decision: "APPROVE" | "DECLINE"; by: string }): Promise<void> {
  await ensureRewardsTables();
  const wallet = input.wallet.toLowerCase();
  const pending = await database.query("SELECT 1 FROM ambassador_applications WHERE wallet = $1 AND status = 'PENDING'", [wallet]);
  if (!pending.rowCount) throw new RewardsError(409, "There is no pending application from that wallet.");
  if (input.decision === "APPROVE") {
    const label = (await database.query<{ answers: ApplicationAnswers }>("SELECT answers FROM ambassador_applications WHERE wallet = $1", [wallet])).rows[0]?.answers;
    await addAmbassador({ wallet, label: typeof label?.x === "string" ? label.x : "", by: input.by });
    await database.query(
      `UPDATE ambassadors SET approved_at = NOW(), trial_ends_at = NOW() + INTERVAL '30 days', programme_status = 'TRIAL',
         missed_months = 0, evaluated_month = NULL, removed_reason = NULL WHERE wallet = $1`,
      [wallet],
    );
  }
  await database.query(
    "UPDATE ambassador_applications SET status = $2, decided_at = NOW(), decided_by = $3 WHERE wallet = $1",
    [wallet, input.decision === "APPROVE" ? "APPROVED" : "DECLINED", input.by.toLowerCase()],
  );
}

// ----- Referral progress and points -----

/** Recomputes each referral's predictions, real-user moment and 10th prediction from the on-chain stakes (all chains). */
export async function refreshReferralProgress(): Promise<number> {
  await ensureRewardsTables();
  const rows = await database.query<{ invited: string; referrer: string; attributed_at: Date; stakes: Date[] | null }>(
    `SELECT lower(r.invited_wallet) AS invited, lower(r.referrer_wallet) AS referrer, r.attributed_at,
            (SELECT array_agg(e.block_timestamp ORDER BY e.block_timestamp) FROM onchain_stats_events e
              WHERE e.event_name = 'Staked' AND lower(e.wallet_address::text) = lower(r.invited_wallet)
                AND e.block_timestamp >= r.attributed_at) AS stakes
       FROM referral_attributions r
       LEFT JOIN referral_progress p ON p.invited_wallet = lower(r.invited_wallet)
      WHERE p.invited_wallet IS NULL OR p.tenth_at IS NULL OR p.updated_at < NOW() - INTERVAL '1 hour'
      ORDER BY p.updated_at NULLS FIRST LIMIT 2000`,
  );
  for (const row of rows.rows) {
    const stakes = row.stakes ?? [];
    const realAt = realUserAt(stakes, row.attributed_at);
    const tenthAt = tenthPredictionAt(stakes, row.attributed_at);
    await database.query(
      `INSERT INTO referral_progress (invited_wallet, referrer_wallet, predictions, real_at, tenth_at, last_stake_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (invited_wallet) DO UPDATE SET referrer_wallet = EXCLUDED.referrer_wallet, predictions = EXCLUDED.predictions,
         real_at = COALESCE(referral_progress.real_at, EXCLUDED.real_at), tenth_at = COALESCE(referral_progress.tenth_at, EXCLUDED.tenth_at),
         last_stake_at = EXCLUDED.last_stake_at, updated_at = NOW()`,
      [row.invited, row.referrer, stakes.length, realAt, tenthAt, stakes.length ? stakes[stakes.length - 1] : null],
    );
  }
  return rows.rows.length;
}

/** SQL for "this referral is flagged": flagged by the owner or the shared-IP check and not cleared by the owner. */
const FLAGGED_SQL = "(r.status = 'FLAGGED' OR (r.ip_shared_flag AND r.status <> 'QUALIFIED'))";

type Credit = (wallet: string, type: "REFERRAL_REAL" | "REFERRAL_TENTH" | "JOIN_BONUS", key: string, points: number, metadata: Record<string, unknown>) => Promise<number>;

/** Referral points under the new rules. Each award is once per key; the daily cap applies as for every award. */
export async function awardReferralPoints(credit: Credit, now = Date.now()): Promise<number> {
  await ensureRewardsTables();
  const rows = await database.query<{ invited: string; referrer: string; real_at: Date; tenth_at: Date | null }>(
    `SELECT p.invited_wallet AS invited, p.referrer_wallet AS referrer, p.real_at, p.tenth_at
       FROM referral_progress p JOIN referral_attributions r ON lower(r.invited_wallet) = p.invited_wallet
      WHERE p.real_at IS NOT NULL AND NOT ${FLAGGED_SQL}
        AND p.referrer_wallet <> p.invited_wallet
        AND NOT EXISTS (SELECT 1 FROM ambassadors a WHERE a.wallet = p.referrer_wallet AND a.removed_reason = 'fraud')
        AND (NOT EXISTS (SELECT 1 FROM leaderboard_point_events l WHERE l.event_type = 'JOIN_BONUS' AND l.event_key = 'join:' || p.invited_wallet)
          OR NOT EXISTS (SELECT 1 FROM leaderboard_point_events l WHERE l.event_type IN ('REFERRAL_REAL', 'REFERRAL_SETTLED', 'QUALIFIED_REFERRAL') AND l.event_key = 'referral:' || p.invited_wallet)
          OR (p.tenth_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM leaderboard_point_events l WHERE l.event_type = 'REFERRAL_TENTH' AND l.event_key = 'tenth:' || p.invited_wallet)))
      LIMIT 500`,
  );
  let awarded = 0;
  for (const row of rows.rows) {
    if (referralExclusion(row.referrer) || referralExclusion(row.invited)) continue;
    awarded += await credit(row.invited, "JOIN_BONUS", `join:${row.invited}`, JOIN_BONUS_POINTS, { referrer: row.referrer }) > 0 ? 1 : 0;
    if (pointsReleased(new Date(row.real_at), now)) {
      const old = await database.query(
        "SELECT 1 FROM leaderboard_point_events WHERE event_type IN ('REFERRAL_SETTLED', 'QUALIFIED_REFERRAL') AND event_key = $1",
        [`referral:${row.invited}`],
      );
      if (!old.rowCount) {
        awarded += await credit(row.referrer, "REFERRAL_REAL", `referral:${row.invited}`, REFERRAL_POINTS, { invitedWallet: row.invited }) > 0 ? 1 : 0;
      }
    }
    if (row.tenth_at) {
      awarded += await credit(row.referrer, "REFERRAL_TENTH", `tenth:${row.invited}`, TENTH_PREDICTION_POINTS, { invitedWallet: row.invited }) > 0 ? 1 : 0;
    }
  }
  return awarded;
}

/** Owner: flag a referral (cancels its held points and its fee share). */
export async function flagReferral(input: { invited: string; reason: string; by: string }): Promise<void> {
  await ensureRewardsTables();
  const reason = input.reason.trim().slice(0, 200);
  if (!reason) throw new RewardsError(400, "Give a reason for the flag.");
  const updated = await database.query(
    "UPDATE referral_attributions SET status = 'FLAGGED', flag_reason = $2 WHERE lower(invited_wallet) = $1",
    [input.invited.toLowerCase(), `${reason} (by ${input.by.toLowerCase()})`],
  );
  if (!updated.rowCount) throw new RewardsError(404, "No referral for that wallet.");
}

/**
 * Owner: remove an ambassador for abuse (wallets funded from their own, device clusters). Their place ends, all their
 * points are wiped with an adjustment, and nothing more is calculated for them.
 */
export async function removeForAbuse(input: { wallet: string; reason: string; by: string }): Promise<number> {
  await ensureRewardsTables();
  const wallet = input.wallet.toLowerCase();
  const reason = input.reason.trim().slice(0, 200);
  if (!reason) throw new RewardsError(400, "Give a reason for the removal.");
  await removeAmbassador({ wallet, by: input.by });
  await database.query("UPDATE ambassadors SET removed_reason = 'fraud', programme_status = NULL WHERE wallet = $1", [wallet]);
  const total = Number((await database.query<{ total: string }>(
    "SELECT COALESCE(SUM(points), 0)::text AS total FROM leaderboard_point_events WHERE lower(wallet_address::text) = $1", [wallet],
  )).rows[0]?.total ?? 0);
  let left = total;
  while (left > 0) {
    const step = Math.min(left, 100_000);
    await adjustPoints({ wallet, points: -step, reason: `Removed from the ambassador programme: ${reason}`, by: input.by });
    left -= step;
  }
  return total;
}

// ----- Trial and monthly levels -----

async function realUsersBetween(referrer: string, from: Date, until: Date): Promise<number> {
  const result = await database.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM referral_progress p JOIN referral_attributions r ON lower(r.invited_wallet) = p.invited_wallet
      WHERE p.referrer_wallet = $1 AND p.real_at >= $2 AND p.real_at < $3 AND NOT ${FLAGGED_SQL}`,
    [referrer, from, until],
  );
  return Number(result.rows[0]?.n ?? 0);
}

/** Ends trials that are over and sets each active ambassador's level once per month. Returns how many changed. */
export async function evaluateAmbassadors(now = Date.now()): Promise<number> {
  await ensureRewardsTables();
  const month = lagosMonth(now);
  let changed = 0;
  const trials = await database.query<{ wallet: string; approved_at: Date; trial_ends_at: Date }>(
    "SELECT wallet, approved_at, trial_ends_at FROM ambassadors WHERE active AND programme_status = 'TRIAL' AND trial_ends_at <= $1",
    [new Date(now)],
  );
  for (const row of trials.rows) {
    const real = await realUsersBetween(row.wallet, new Date(row.approved_at), new Date(row.trial_ends_at));
    if (real >= TRIAL_TARGET) {
      await database.query("UPDATE ambassadors SET programme_status = 'ACTIVE', evaluated_month = $2, missed_months = 0 WHERE wallet = $1", [row.wallet, month]);
      await database.query(
        `INSERT INTO ambassador_levels (wallet, month, level, real_users_before, missed_months) VALUES ($1, $2, 'BRONZE', $3, 0)
         ON CONFLICT (wallet, month) DO NOTHING`, [row.wallet, month, real],
      );
    } else {
      await removeAmbassador({ wallet: row.wallet, by: "rewards-programme" });
      await database.query("UPDATE ambassadors SET removed_reason = 'trial', programme_status = NULL WHERE wallet = $1", [row.wallet]);
    }
    changed += 1;
  }
  const due = await database.query<{ wallet: string; missed_months: number }>(
    "SELECT wallet, missed_months FROM ambassadors WHERE active AND programme_status = 'ACTIVE' AND (evaluated_month IS NULL OR evaluated_month < $1)",
    [month],
  );
  for (const row of due.rows) {
    const last = previousMonth(month);
    const real = await realUsersBetween(row.wallet, monthStart(last), monthStart(month));
    const result = evaluateMonth(real, row.missed_months);
    if (result.dropped) {
      await removeAmbassador({ wallet: row.wallet, by: "rewards-programme" });
      await database.query("UPDATE ambassadors SET removed_reason = 'missed targets', programme_status = NULL, missed_months = $2, evaluated_month = $3 WHERE wallet = $1",
        [row.wallet, result.missedMonths, month]);
    } else {
      await database.query("UPDATE ambassadors SET missed_months = $2, evaluated_month = $3 WHERE wallet = $1", [row.wallet, result.missedMonths, month]);
      await database.query(
        `INSERT INTO ambassador_levels (wallet, month, level, real_users_before, missed_months) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (wallet, month) DO UPDATE SET level = EXCLUDED.level, real_users_before = EXCLUDED.real_users_before, missed_months = EXCLUDED.missed_months`,
        [row.wallet, month, result.level, real, result.missedMonths],
      );
    }
    changed += 1;
  }
  return changed;
}

// ----- Content -----

export async function submitContent(wallet: string, url: unknown, note: unknown): Promise<void> {
  await ensureRewardsTables();
  const amb = await database.query("SELECT 1 FROM ambassadors WHERE wallet = $1 AND active", [wallet.toLowerCase()]);
  if (!amb.rowCount) throw new RewardsError(403, "Only ambassadors can submit content.");
  const cleaned = cleanContentSubmission(url, note);
  if ("error" in cleaned) throw new RewardsError(400, cleaned.error);
  const open = await database.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM ambassador_content WHERE wallet = $1 AND status = 'PENDING'", [wallet.toLowerCase()]);
  if (Number(open.rows[0]?.n ?? 0) >= 20) throw new RewardsError(429, "You have 20 submissions waiting for review. Wait for those first.");
  await database.query("INSERT INTO ambassador_content (wallet, url, note) VALUES ($1, $2, $3)", [wallet.toLowerCase(), cleaned.url, cleaned.note]);
}

export async function listContent(status: "PENDING" | "ALL" = "PENDING") {
  await ensureRewardsTables();
  const rows = await database.query<{ id: string; wallet: string; url: string; note: string; status: string; points: number; submitted_at: Date; username: string | null }>(
    `SELECT c.id::text, c.wallet, c.url, c.note, c.status, c.points, c.submitted_at, p.username
       FROM ambassador_content c LEFT JOIN wallet_profiles p ON p.wallet = c.wallet
      WHERE $1 = 'ALL' OR c.status = 'PENDING' ORDER BY c.submitted_at DESC LIMIT 300`,
    [status],
  );
  return rows.rows.map((row) => ({ ...row, submittedAt: new Date(row.submitted_at).toISOString() }));
}

/** Owner: approve content with points (1 to 100) or decline it. Points are added only on approval. */
export async function decideContent(input: { id: string; decision: "APPROVE" | "DECLINE"; points?: unknown; by: string }): Promise<void> {
  await ensureRewardsTables();
  const points = input.decision === "APPROVE" ? Number(input.points) : 0;
  if (input.decision === "APPROVE" && (!Number.isInteger(points) || points < 1 || points > CONTENT_POINTS_MAX)) {
    throw new RewardsError(400, `Points must be a whole number from 1 to ${CONTENT_POINTS_MAX}.`);
  }
  const updated = await database.query<{ wallet: string }>(
    `UPDATE ambassador_content SET status = $2, points = $3, decided_at = NOW(), decided_by = $4
      WHERE id = $1 AND status = 'PENDING' RETURNING wallet`,
    [input.id, input.decision === "APPROVE" ? "APPROVED" : "DECLINED", points, input.by.toLowerCase()],
  );
  const wallet = updated.rows[0]?.wallet;
  if (!wallet) throw new RewardsError(409, "That submission was already reviewed.");
  if (points > 0) {
    await database.query(
      `INSERT INTO leaderboard_point_events (wallet_address, event_type, event_key, points, metadata)
       VALUES ($1, 'CONTENT_APPROVED', $2, $3, $4::jsonb) ON CONFLICT (event_type, event_key) DO NOTHING`,
      [wallet, `content:${input.id}`, points, JSON.stringify({ contentId: input.id, by: input.by.toLowerCase() })],
    );
  }
}

// ----- Weekly earnings -----

export type RewardsTarget = { chainId: number; manager: string; rewardsPot: string | null; defaultFeeBps: number };

type StakeRow = { wallet: string; gross: string; fee: string | null; at: Date };

/** Pure-ish core: one week's earnings for one chain, from released markets and their stakes. */
export function computeWeekEarnings(input: {
  releases: Array<{ marketId: string; released: bigint; stakes: StakeRow[] }>;
  referrals: Map<string, { referrer: string; realAt: Date | null; flagged: boolean }>;
  levelAt: (referrer: string, at: Date) => string | null;
  excludedReferrers: Set<string>;
  affiliateLaunchAt: Date | null;
  defaultFeeBps: number;
}): { potInflow: bigint; earners: Map<string, { amount: bigint; roles: Set<string>; byReferral: Map<string, bigint> }> } {
  let potInflow = 0n;
  const earners = new Map<string, { amount: bigint; roles: Set<string>; byReferral: Map<string, bigint> }>();
  for (const release of input.releases) {
    potInflow += potShareOf(release.released);
    for (const stake of release.stakes) {
      const referral = input.referrals.get(stake.wallet);
      if (!referral || referral.referrer === stake.wallet || input.excludedReferrers.has(referral.referrer)) continue;
      const share = shareForStake({
        stakeAt: stake.at, realAt: referral.realAt, flagged: referral.flagged,
        ambassadorLevel: input.levelAt(referral.referrer, stake.at), affiliateLaunchAt: input.affiliateLaunchAt,
      });
      if (!share) continue;
      const fee = stake.fee !== null ? BigInt(stake.fee) : tradingFeeOf(BigInt(stake.gross), input.defaultFeeBps);
      const amount = shareOf(fee, share.bps);
      if (amount <= 0n) continue;
      const entry = earners.get(referral.referrer) ?? { amount: 0n, roles: new Set<string>(), byReferral: new Map<string, bigint>() };
      entry.amount += amount;
      entry.roles.add(share.role);
      entry.byReferral.set(stake.wallet, (entry.byReferral.get(stake.wallet) ?? 0n) + amount);
      earners.set(referral.referrer, entry);
    }
  }
  return { potInflow, earners };
}

function affiliateLaunchAt(): Date | null {
  const raw = process.env.REWARDS_AFFILIATE_START_AT?.trim();
  if (!raw) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Calculates (or recalculates, until posted) one week for one chain and stores it with each earner's proof. */
export async function calculateWeek(target: RewardsTarget, start: Date): Promise<{ status: string; total: bigint; earners: number }> {
  await ensureRewardsTables();
  const weekId = weekIdOf(start);
  const end = new Date(start.getTime() + 7 * DAY_MS);
  const existing = await database.query<{ status: string }>("SELECT status FROM rewards_weeks WHERE chain_id = $1 AND week_id = $2", [target.chainId, weekId.toString()]);
  if (existing.rows[0]?.status === "POSTED") throw new RewardsError(409, "That week is already posted.");

  const released = await database.query<{ market_id: string; amount: string }>(
    `SELECT market_id::text, gross_amount::text AS amount FROM onchain_stats_events
      WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'TradingFeesReleased' AND block_timestamp >= $3 AND block_timestamp < $4`,
    [target.chainId, target.manager, start, end],
  );
  const releases: Array<{ marketId: string; released: bigint; stakes: StakeRow[] }> = [];
  const stakers = new Set<string>();
  for (const row of released.rows) {
    const stakes = await database.query<StakeRow>(
      `SELECT lower(wallet_address::text) AS wallet, gross_amount::text AS gross, fee_amount::text AS fee, block_timestamp AS at
         FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND market_id = $3 AND wallet_address IS NOT NULL`,
      [target.chainId, target.manager, row.market_id],
    );
    stakes.rows.forEach((stake) => stakers.add(stake.wallet));
    releases.push({ marketId: row.market_id, released: BigInt(row.amount ?? "0"), stakes: stakes.rows.map((s) => ({ ...s, at: new Date(s.at) })) });
  }
  const referrals = new Map<string, { referrer: string; realAt: Date | null; flagged: boolean }>();
  if (stakers.size) {
    const rows = await database.query<{ invited: string; referrer: string; real_at: Date | null; flagged: boolean }>(
      `SELECT lower(r.invited_wallet) AS invited, lower(r.referrer_wallet) AS referrer, p.real_at, ${FLAGGED_SQL} AS flagged
         FROM referral_attributions r LEFT JOIN referral_progress p ON p.invited_wallet = lower(r.invited_wallet)
        WHERE lower(r.invited_wallet) = ANY($1::text[])`,
      [[...stakers]],
    );
    for (const row of rows.rows) referrals.set(row.invited, { referrer: row.referrer, realAt: row.real_at ? new Date(row.real_at) : null, flagged: row.flagged });
  }
  const referrers = [...new Set([...referrals.values()].map((r) => r.referrer))];
  const levels = new Map<string, string>();
  const excluded = new Set<string>(referrers.filter((wallet) => referralExclusion(wallet)));
  if (referrers.length) {
    const levelRows = await database.query<{ wallet: string; month: string; level: string }>(
      "SELECT wallet, month, level FROM ambassador_levels WHERE wallet = ANY($1::text[])", [referrers],
    );
    for (const row of levelRows.rows) levels.set(`${row.wallet}:${row.month}`, row.level);
    const fraud = await database.query<{ wallet: string }>("SELECT wallet FROM ambassadors WHERE wallet = ANY($1::text[]) AND removed_reason = 'fraud'", [referrers]);
    fraud.rows.forEach((row) => excluded.add(row.wallet));
  }
  const result = computeWeekEarnings({
    releases, referrals, excludedReferrers: excluded, affiliateLaunchAt: affiliateLaunchAt(), defaultFeeBps: target.defaultFeeBps,
    levelAt: (referrer, at) => levels.get(`${referrer}:${lagosMonth(at)}`) ?? null,
  });
  const entries = [...result.earners.entries()].map(([wallet, e]) => ({ wallet, ...e })).sort((a, b) => a.wallet.localeCompare(b.wallet));
  const total = entries.reduce((sum, e) => sum + e.amount, 0n);
  if (total > result.potInflow) throw new Error(`Week ${weekId} on chain ${target.chainId}: earnings exceed the pot's share; nothing stored.`);
  const tree = entries.length ? buildRewardTree(weekId, entries.map((e) => ({ wallet: getAddress(e.wallet), amount: e.amount }))) : null;
  const status = entries.length ? "CALCULATED" : "EMPTY";

  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM rewards_earnings WHERE chain_id = $1 AND week_id = $2", [target.chainId, weekId.toString()]);
    await client.query(
      `INSERT INTO rewards_weeks (chain_id, week_id, week_start, manager_address, status, root, total, pot_inflow, earners, calculated_at, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NULL)
       ON CONFLICT (chain_id, week_id) DO UPDATE SET status = EXCLUDED.status, root = EXCLUDED.root, total = EXCLUDED.total,
         pot_inflow = EXCLUDED.pot_inflow, earners = EXCLUDED.earners, calculated_at = NOW(), error = NULL`,
      [target.chainId, weekId.toString(), start, target.manager, status, tree?.root ?? null, total.toString(), result.potInflow.toString(), entries.length],
    );
    for (const [index, entry] of entries.entries()) {
      await client.query(
        `INSERT INTO rewards_earnings (chain_id, week_id, wallet, role, amount, proof, by_referral) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
        [target.chainId, weekId.toString(), entry.wallet, entry.roles.size > 1 ? "BOTH" : [...entry.roles][0], entry.amount.toString(),
          JSON.stringify(tree!.proofs[index]), JSON.stringify(Object.fromEntries([...entry.byReferral].map(([k, v]) => [k, v.toString()])))],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return { status, total, earners: entries.length };
}

/** Calculates every finished week since REWARDS_START_AT (default: the last 4 weeks) that isn't posted yet. */
export async function calculateFinishedWeeks(targets: RewardsTarget[], now = Date.now()): Promise<number> {
  await ensureRewardsTables();
  const startRaw = process.env.REWARDS_START_AT?.trim();
  const configured = startRaw ? new Date(startRaw) : null;
  const first = weekStart(configured && !Number.isNaN(configured.getTime()) ? configured : now - 28 * DAY_MS);
  // A week is calculated two hours after it ends, so the event index has caught up with its last blocks.
  const current = weekStart(now - 2 * 3_600_000);
  let count = 0;
  for (const target of targets) {
    for (let start = first; start < current; start = new Date(start.getTime() + 7 * DAY_MS)) {
      const row = await database.query<{ status: string; calculated_at: Date }>(
        "SELECT status, calculated_at FROM rewards_weeks WHERE chain_id = $1 AND week_id = $2", [target.chainId, weekIdOf(start).toString()],
      );
      const status = row.rows[0]?.status;
      if (status === "POSTED" || status === "EMPTY") continue;
      // Recalculated at most hourly until posted, so a flag raised after the week still removes the referral.
      if (status && now - new Date(row.rows[0].calculated_at).getTime() < 3_600_000) continue;
      await calculateWeek(target, start).catch((error) => console.warn(`Rewards week ${start.toISOString()} on ${target.chainId} skipped:`, error instanceof Error ? error.message : "unknown error"));
      count += 1;
    }
  }
  return count;
}

// ----- Dashboards -----

export type ReferralListRow = {
  wallet: string; username: string | null; state: ReferralState; lastActiveAt: string | null; predictions: number;
  /** Last week's earnings from this referral, per chain id, in that chain's USDT smallest unit (decimals differ by chain). */
  earnedThisWeek: Record<string, string>;
};

export type AmbassadorDashboard = {
  status: "TRIAL" | "ACTIVE";
  trialEndsAt: string | null; trialDaysLeft: number | null; trialRealUsers: number | null; trialTarget: number;
  month: string; realUsersThisMonth: number; monthlyTarget: number; missedMonths: number;
  level: string | null; levelShareBps: number; nextLevel: { level: string; needed: number } | null;
  points: { earned: number; held: number; cancelled: number };
  content: Array<{ id: string; url: string; note: string; status: string; points: number; submittedAt: string }>;
  /** thisWeek is per chain id, in that chain's USDT smallest unit. */
  earnings: { thisWeek: Record<string, string>; weeks: Array<{ chainId: number; weekId: string; weekStart: string; amount: string; status: string }> };
  referrals: ReferralListRow[];
};

/** The ambassador's own dashboard. Never shows a referral's stake amounts. */
export async function ambassadorDashboard(wallet: string, now = Date.now()): Promise<AmbassadorDashboard | null> {
  await ensureRewardsTables();
  const address = wallet.toLowerCase();
  const amb = (await database.query<{ programme_status: string | null; approved_at: Date | null; trial_ends_at: Date | null; missed_months: number }>(
    "SELECT programme_status, approved_at, trial_ends_at, missed_months FROM ambassadors WHERE wallet = $1 AND active", [address],
  )).rows[0];
  if (!amb) return null;
  const month = lagosMonth(now);
  const status = amb.programme_status === "ACTIVE" ? "ACTIVE" : "TRIAL";
  const realThisMonth = await realUsersBetween(address, monthStart(month), new Date(now + 1));
  const trialReal = status === "TRIAL" && amb.approved_at ? await realUsersBetween(address, new Date(amb.approved_at), new Date(now + 1)) : null;
  const levelRow = (await database.query<{ level: string }>("SELECT level FROM ambassador_levels WHERE wallet = $1 AND month = $2", [address, month])).rows[0];
  const level = status === "ACTIVE" ? levelRow?.level ?? "BRONZE" : null;
  const next = (() => {
    const upcoming = levelFor(realThisMonth);
    const ladder = [["BRONZE", MONTHLY_TARGET], ["SILVER", 40], ["GOLD", 100]] as const;
    const target = ladder.find(([name]) => !upcoming || ladder.findIndex(([n]) => n === name) > ladder.findIndex(([n]) => n === upcoming));
    return target ? { level: target[0], needed: Math.max(0, target[1] - realThisMonth) } : null;
  })();

  const refs = await database.query<{ invited: string; username: string | null; real_at: Date | null; last_stake_at: Date | null; predictions: number; flagged: boolean }>(
    `SELECT lower(r.invited_wallet) AS invited, w.username, p.real_at, p.last_stake_at, COALESCE(p.predictions, 0) AS predictions, ${FLAGGED_SQL} AS flagged
       FROM referral_attributions r
       LEFT JOIN referral_progress p ON p.invited_wallet = lower(r.invited_wallet)
       LEFT JOIN wallet_profiles w ON w.wallet = lower(r.invited_wallet)
      WHERE lower(r.referrer_wallet) = $1 ORDER BY r.attributed_at DESC LIMIT 500`,
    [address],
  );
  const thisWeek = weekIdOf(weekStart(now - 7 * DAY_MS)).toString();
  const weekRows = await database.query<{ chain_id: number; week_id: string; week_start: Date; amount: string; status: string; by_referral: Record<string, string> }>(
    `SELECT e.chain_id, e.week_id::text, w.week_start, e.amount::text, w.status, e.by_referral
       FROM rewards_earnings e JOIN rewards_weeks w ON w.chain_id = e.chain_id AND w.week_id = e.week_id
      WHERE e.wallet = $1 ORDER BY e.week_id DESC LIMIT 26`,
    [address],
  );
  const lastWeek = weekRows.rows.filter((row) => row.week_id === thisWeek);
  // Per chain, because USDT has different decimals on each chain.
  const byReferral = new Map<string, Record<string, string>>();
  const weekTotals: Record<string, string> = {};
  for (const row of lastWeek) {
    const chain = String(row.chain_id);
    weekTotals[chain] = (BigInt(weekTotals[chain] ?? "0") + BigInt(row.amount)).toString();
    for (const [k, v] of Object.entries(row.by_referral ?? {})) {
      const entry = byReferral.get(k) ?? {};
      entry[chain] = (BigInt(entry[chain] ?? "0") + BigInt(v)).toString();
      byReferral.set(k, entry);
    }
  }
  let held = 0;
  let cancelled = 0;
  for (const row of refs.rows) {
    if (!row.real_at) continue;
    if (row.flagged) cancelled += REFERRAL_POINTS;
    else if (!pointsReleased(new Date(row.real_at), now)) held += REFERRAL_POINTS;
  }
  const earned = Number((await database.query<{ total: string }>(
    "SELECT COALESCE(SUM(points), 0)::text AS total FROM leaderboard_point_events WHERE lower(wallet_address::text) = $1", [address],
  )).rows[0]?.total ?? 0);
  const content = (await database.query<{ id: string; url: string; note: string; status: string; points: number; submitted_at: Date }>(
    "SELECT id::text, url, note, status, points, submitted_at FROM ambassador_content WHERE wallet = $1 ORDER BY submitted_at DESC LIMIT 50", [address],
  )).rows.map((row) => ({ id: row.id, url: row.url, note: row.note, status: row.status, points: row.points, submittedAt: new Date(row.submitted_at).toISOString() }));

  const trialEnds = amb.trial_ends_at ? new Date(amb.trial_ends_at) : amb.approved_at ? trialEndsAt(new Date(amb.approved_at)) : null;
  return {
    status,
    trialEndsAt: status === "TRIAL" && trialEnds ? trialEnds.toISOString() : null,
    trialDaysLeft: status === "TRIAL" && trialEnds ? Math.max(0, Math.ceil((trialEnds.getTime() - now) / DAY_MS)) : null,
    trialRealUsers: trialReal, trialTarget: TRIAL_TARGET,
    month, realUsersThisMonth: realThisMonth, monthlyTarget: MONTHLY_TARGET, missedMonths: amb.missed_months ?? 0,
    level, levelShareBps: levelShareBps(level), nextLevel: status === "ACTIVE" ? next : null,
    points: { earned, held, cancelled }, content,
    earnings: {
      thisWeek: weekTotals,
      weeks: weekRows.rows.map((row) => ({ chainId: row.chain_id, weekId: row.week_id, weekStart: new Date(row.week_start).toISOString(), amount: row.amount, status: row.status })),
    },
    referrals: refs.rows.map((row) => ({
      wallet: row.invited, username: row.username,
      state: referralState({ flagged: row.flagged, realAt: row.real_at ? new Date(row.real_at) : null, lastStakeAt: row.last_stake_at ? new Date(row.last_stake_at) : null, now }),
      lastActiveAt: row.last_stake_at ? new Date(row.last_stake_at).toISOString() : null,
      predictions: Number(row.predictions),
      earnedThisWeek: byReferral.get(row.invited) ?? {},
    })),
  };
}

/** Claims for a wallet: posted weeks with amount and proof (for the Claim button), and weeks still to be posted. */
export async function claimsFor(wallet: string) {
  await ensureRewardsTables();
  const rows = await database.query<{ chain_id: number; week_id: string; week_start: Date; amount: string; proof: string[]; status: string; posted_at: Date | null }>(
    `SELECT e.chain_id, e.week_id::text, w.week_start, e.amount::text, e.proof, w.status, w.posted_at
       FROM rewards_earnings e JOIN rewards_weeks w ON w.chain_id = e.chain_id AND w.week_id = e.week_id
      WHERE e.wallet = $1 ORDER BY e.week_id DESC LIMIT 104`,
    [wallet.toLowerCase()],
  );
  return rows.rows.map((row) => ({
    chainId: row.chain_id, weekId: row.week_id, weekStart: new Date(row.week_start).toISOString(), amount: row.amount,
    status: row.status, claimableFrom: row.posted_at ? new Date(new Date(row.posted_at).getTime() + DAY_MS).toISOString() : null,
    proof: row.status === "POSTED" ? row.proof : [],
  }));
}

/** Monthly referral leaderboard: real users brought this month (Lagos time), top 50. */
export async function monthlyReferralLeaderboard(month = lagosMonth(Date.now())) {
  await ensureRewardsTables();
  const rows = await database.query<{ wallet: string; real_users: string; username: string | null; ambassador: boolean }>(
    `SELECT p.referrer_wallet AS wallet, COUNT(*)::text AS real_users, w.username,
            EXISTS (SELECT 1 FROM ambassadors a WHERE a.wallet = p.referrer_wallet AND a.active) AS ambassador
       FROM referral_progress p JOIN referral_attributions r ON lower(r.invited_wallet) = p.invited_wallet
       LEFT JOIN wallet_profiles w ON w.wallet = p.referrer_wallet
      WHERE p.real_at >= $1 AND p.real_at < $2 AND NOT ${FLAGGED_SQL}
      GROUP BY p.referrer_wallet, w.username ORDER BY COUNT(*) DESC, p.referrer_wallet LIMIT 80`,
    [monthStart(month), monthStart(nextMonth(month))],
  );
  return rows.rows
    .filter((row) => !referralExclusion(row.wallet))
    .slice(0, 50)
    .map((row, index) => ({ rank: index + 1, wallet: row.wallet, username: row.username, realUsers: Number(row.real_users), ambassador: row.ambassador }));
}

function nextMonth(month: string): string {
  const [year, m] = month.split("-").map(Number);
  return m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, "0")}`;
}

/** The questions the site's "Become an ambassador" form shows. */
export function applicationQuestions() {
  return APPLICATION_QUESTIONS;
}

export const PROGRAMME_RULES = { HOLD_DAYS };
