import { formatUnits } from "viem";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { getFeeTokenDecimals } from "./feeToken.js";
import { isTeamWallet, referralExclusion, refreshKnownValidators } from "./referralEligibility.js";
import { checkBooster, type BoosterCheck } from "./holderBooster.js";
import { QUICK_DAILY_CAP, runQuickRoundsPoints } from "./quickRoundsPoints.js";
import { refreshEarlyTesters } from "./earlyTesters.js";

/**
 * Points v2. Points come only from activity that is real and finished:
 *
 * - A prediction, when its market settles with YES or NO (refunded and INVALID markets earn nothing): 10, plus 1 per
 *   whole unit staked (up to 50), plus 10 when the wallet staked on the winning side. At least 1 unit staked.
 * - A daily streak: 5 per day in a row with a prediction, up to 35 (7 days), once per day, when that day's prediction
 *   settles.
 * - A referral: 20 to the referrer when the invited wallet's first prediction settles.
 * - A validator vote that matches the final result: 15 per question.
 * - Quick Rounds: 2 per round that ends UP or DOWN, plus 3 for the winning side; at most 100 a day (quickRoundsPoints).
 * - Paid market proposals: 50 when published (pointsStore / paidSubmissionStore, unchanged).
 * - Holder booster: ×2 (a HOLDER_BOOST event equal to the base) for wallets holding 100,000+ SHALOM or a Genesis 625
 *   NFT when the points are credited.
 *
 * A wallet earns at most 500 of these points a day (Lagos time), booster included. Only markets and votes finalized
 * after Points v2 started count, so nobody is paid twice for a stake that earned points under the old rules.
 */

export const DAILY_CAP = 500;
export const CAPPED_TYPES = ["MARKET_SETTLED", "STREAK", "REFERRAL_SETTLED", "VALIDATOR_VOTE", "HOLDER_BOOST", "QUICK_ROUND"] as const;
export const BOOSTED_TYPES = ["MARKET_SETTLED", "STREAK", "REFERRAL_SETTLED", "VALIDATOR_VOTE", "QUALIFIED_PAID_SUBMISSION", "QUICK_ROUND"] as const;
const YES = 1;
const NO = 2;

/** Pure: points for one settled prediction. */
export function predictionPoints(stakeUnits: number, right: boolean): number {
  if (!(stakeUnits >= 1)) return 0;
  return 10 + Math.min(50, Math.floor(stakeUnits)) + (right ? 10 : 0);
}

/** Pure: the Lagos calendar day of a moment, "2026-12-04". */
export function lagosDay(at: Date | number): string {
  return new Date(new Date(at).getTime() + 3_600_000).toISOString().slice(0, 10);
}

function previousDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Pure: days in a row with a prediction, ending on `day` (at most 7). */
export function streakLength(days: ReadonlySet<string>, day: string): number {
  let length = 0;
  let current = day;
  while (length < 7 && days.has(current)) {
    length += 1;
    current = previousDay(current);
  }
  return length;
}

/** Pure: streak points for a run of days. */
export function streakPoints(length: number): number {
  return 5 * Math.max(0, Math.min(7, Math.floor(length)));
}

/** Pure: how much of an award fits under the daily cap. */
export function capped(points: number, alreadyToday: number, cap = DAILY_CAP): number {
  return Math.max(0, Math.min(points, cap - Math.max(0, alreadyToday)));
}

let tablesReady = false;
let startedAt: Date | null = null;

async function ensureTables(): Promise<Date> {
  if (tablesReady && startedAt) return startedAt;
  await database.query(`CREATE TABLE IF NOT EXISTS points_engine_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS points_processed (
      kind TEXT NOT NULL, ref TEXT NOT NULL, processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (kind, ref)
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS points_boost_checks (
      event_id BIGINT PRIMARY KEY, wallet_address TEXT NOT NULL, boosted BOOLEAN NOT NULL,
      proof JSONB NOT NULL DEFAULT '{}'::jsonb, checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS points_boost_checks_wallet_idx ON points_boost_checks (lower(wallet_address::text), checked_at DESC)");
  // Points v2 starts the first time this runs; earlier settlements were paid under the old rules.
  await database.query(
    "INSERT INTO points_engine_state (key, value) VALUES ('v2_started_at', $1) ON CONFLICT (key) DO NOTHING",
    [new Date().toISOString()],
  );
  const row = await database.query<{ value: string }>("SELECT value FROM points_engine_state WHERE key = 'v2_started_at'");
  startedAt = new Date(row.rows[0]?.value ?? Date.now());
  tablesReady = true;
  return startedAt;
}

async function pointsToday(wallet: string, types: readonly string[] = CAPPED_TYPES): Promise<number> {
  const result = await database.query<{ total: string }>(
    `SELECT COALESCE(SUM(points), 0)::text AS total FROM leaderboard_point_events
      WHERE lower(wallet_address::text) = $1 AND event_type = ANY($2::text[])
        AND (created_at AT TIME ZONE 'Africa/Lagos')::date = (NOW() AT TIME ZONE 'Africa/Lagos')::date`,
    [wallet, [...types]],
  );
  return Number(result.rows[0]?.total ?? 0);
}

/** Credits points once per key, within the daily cap. Returns what was credited (0 when capped or already done). */
async function credit(wallet: string, eventType: typeof CAPPED_TYPES[number], eventKey: string, points: number, metadata: Record<string, unknown>): Promise<number> {
  const address = wallet.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address) || points <= 0) return 0;
  // Team wallets (owner, validators, market creators, Support admin) never earn points.
  if (isTeamWallet(address)) return 0;
  // Quick Rounds have their own, smaller daily cap inside the overall one.
  const quickRoom = eventType === "QUICK_ROUND" ? QUICK_DAILY_CAP - await pointsToday(address, ["QUICK_ROUND"]) : Infinity;
  const amount = Math.min(capped(points, await pointsToday(address)), Math.max(0, quickRoom));
  if (amount <= 0) return 0;
  const inserted = await database.query(
    `INSERT INTO leaderboard_point_events (wallet_address, event_type, event_key, points, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (event_type, event_key) DO NOTHING`,
    [address, eventType, eventKey.slice(0, 256), amount, JSON.stringify({ ...metadata, ...(amount < points ? { cappedFrom: points } : {}) })],
  );
  return (inserted.rowCount ?? 0) > 0 ? amount : 0;
}

async function markProcessed(kind: string, ref: string): Promise<void> {
  await database.query("INSERT INTO points_processed (kind, ref) VALUES ($1, $2) ON CONFLICT DO NOTHING", [kind, ref]);
}

async function settleMarkets(manager: string, since: Date, decimals: number): Promise<number> {
  const finalized = await database.query<{ market_id: string; outcome: number }>(
    `SELECT e.market_id::text, e.outcome FROM onchain_stats_events e
      WHERE e.chain_id = $1 AND e.manager_address = $2 AND e.event_name = 'MarketFinalized' AND e.block_timestamp >= $3
        AND NOT EXISTS (SELECT 1 FROM points_processed p WHERE p.kind = 'market' AND p.ref = $2 || ':' || e.market_id::text)
      ORDER BY e.block_number, e.log_index LIMIT 25`,
    [NETWORK.chainId, manager, since],
  );
  let count = 0;
  for (const market of finalized.rows) {
    const ref = `${manager}:${market.market_id}`;
    if (market.outcome !== YES && market.outcome !== NO) { await markProcessed("market", ref); continue; }
    const stakes = await database.query<{ wallet: string; total: string; yes: string; no: string; first: Date }>(
      `SELECT wallet_address AS wallet, SUM(gross_amount)::text AS total,
              COALESCE(SUM(gross_amount) FILTER (WHERE yes_side IS TRUE), 0)::text AS yes,
              COALESCE(SUM(gross_amount) FILTER (WHERE yes_side IS FALSE), 0)::text AS no,
              MIN(block_timestamp) AS first
         FROM onchain_stats_events
        WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND market_id = $3 AND wallet_address IS NOT NULL
        GROUP BY wallet_address`,
      [NETWORK.chainId, manager, market.market_id],
    );
    for (const stake of stakes.rows) {
      const units = Number(formatUnits(BigInt(stake.total.split(".")[0] ?? "0"), decimals));
      const winning = market.outcome === YES ? stake.yes : stake.no;
      const right = BigInt(winning.split(".")[0] ?? "0") > 0n;
      const points = predictionPoints(units, right);
      if (points === 0) continue;
      await credit(stake.wallet, "MARKET_SETTLED", `settled:${ref}:${stake.wallet}`, points, {
        manager, marketId: market.market_id, outcome: market.outcome === YES ? "YES" : "NO", stakeUnits: units, right,
      });
      // Streak for the day of this prediction (Lagos time), once per day.
      const day = lagosDay(stake.first);
      const days = await database.query<{ day: string }>(
        `SELECT DISTINCT to_char((block_timestamp AT TIME ZONE 'Africa/Lagos')::date, 'YYYY-MM-DD') AS day
           FROM onchain_stats_events
          WHERE chain_id = $1 AND event_name = 'Staked' AND wallet_address = $2
            AND block_timestamp BETWEEN $3::timestamptz - INTERVAL '8 days' AND $3::timestamptz + INTERVAL '1 day'`,
        [NETWORK.chainId, stake.wallet, stake.first],
      );
      const length = streakLength(new Set(days.rows.map((row) => row.day)), day);
      await credit(stake.wallet, "STREAK", `streak:${stake.wallet}:${day}`, streakPoints(length), { day, daysInARow: length });
      // Referral: the referrer earns when the invited wallet's first prediction settles.
      const attribution = await database.query<{ referrer_wallet: string; status: string }>(
        "SELECT referrer_wallet, status FROM referral_attributions WHERE invited_wallet = $1",
        [stake.wallet],
      ).catch(() => ({ rows: [] as Array<{ referrer_wallet: string; status: string }> }));
      const referrer = attribution.rows[0];
      if (referrer && referrer.status === "QUALIFIED" && referrer.referrer_wallet.toLowerCase() !== stake.wallet && !referralExclusion(referrer.referrer_wallet)) {
        const old = await database.query("SELECT 1 FROM leaderboard_point_events WHERE event_type = 'QUALIFIED_REFERRAL' AND event_key = $1", [`referral:${stake.wallet}`]);
        if (old.rows.length === 0) {
          await credit(referrer.referrer_wallet, "REFERRAL_SETTLED", `referral:${stake.wallet}`, 20, { invitedWallet: stake.wallet, marketId: market.market_id });
        }
      }
    }
    await markProcessed("market", ref);
    count += 1;
  }
  return count;
}

async function creditValidatorVotes(manager: string, since: Date): Promise<number> {
  const results = await database.query<{ question: string; outcome: number }>(
    `SELECT e.market_id::text AS question, e.outcome FROM onchain_stats_events e
      WHERE e.chain_id = $1 AND e.manager_address = $2 AND e.event_name = 'ResultFinalized' AND e.block_timestamp >= $3
        AND NOT EXISTS (SELECT 1 FROM points_processed p WHERE p.kind = 'question' AND p.ref = $2 || ':' || e.market_id::text)
      ORDER BY e.block_number, e.log_index LIMIT 50`,
    [NETWORK.chainId, manager, since],
  );
  let count = 0;
  for (const result of results.rows) {
    const ref = `${manager}:${result.question}`;
    if (result.outcome === YES || result.outcome === NO) {
      const voters = await database.query<{ wallet: string }>(
        `SELECT DISTINCT wallet_address AS wallet FROM onchain_stats_events
          WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'VoteSubmitted' AND market_id = $3 AND outcome = $4`,
        [NETWORK.chainId, manager, result.question, result.outcome],
      );
      for (const voter of voters.rows) {
        await credit(voter.wallet, "VALIDATOR_VOTE", `vote:${ref}:${voter.wallet}`, 15, { questionId: result.question, outcome: result.outcome === YES ? "YES" : "NO" });
        count += 1;
      }
    }
    await markProcessed("question", ref);
  }
  return count;
}

async function applyBooster(since: Date): Promise<number> {
  const events = await database.query<{ id: string; wallet: string; event_type: string; event_key: string; points: number }>(
    `SELECT e.id::text, lower(e.wallet_address) AS wallet, e.event_type, e.event_key, e.points FROM leaderboard_point_events e
      WHERE e.event_type = ANY($1::text[]) AND e.created_at >= $2 AND e.points > 0
        AND NOT EXISTS (SELECT 1 FROM points_boost_checks b WHERE b.event_id = e.id)
      ORDER BY e.id LIMIT 100`,
    [[...BOOSTED_TYPES], since],
  );
  const checks = new Map<string, BoosterCheck | null>();
  let boosted = 0;
  for (const event of events.rows) {
    if (!checks.has(event.wallet)) checks.set(event.wallet, await checkBooster(event.wallet).catch(() => null));
    const check = checks.get(event.wallet) ?? null;
    if (check === null) continue; // could not decide now; tried again next run
    if (check.boosted) {
      const credited = await credit(event.wallet, "HOLDER_BOOST", `boost:${event.id}`, event.points, {
        baseType: event.event_type, baseKey: event.event_key,
        shalom: check.shalom, genesis: check.genesis ? { holds: check.genesis.holds, claws: check.genesis.claws, block: check.genesis.block } : null,
      });
      if (credited > 0) boosted += 1;
    }
    await database.query(
      "INSERT INTO points_boost_checks (event_id, wallet_address, boosted, proof) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (event_id) DO NOTHING",
      [event.id, event.wallet, check.boosted, JSON.stringify({ shalom: check.shalom, genesis: check.genesis })],
    );
  }
  return boosted;
}

let running = false;
let lastRun = 0;

/**
 * One pass of Points v2: settled markets, validator votes, then the holder booster. Called after each indexer batch;
 * runs at most once a minute, one at a time (also across servers, by a database lock). Never throws.
 */
export async function runPointsEngine(now = Date.now()): Promise<{ markets: number; votes: number; quick: number; boosts: number } | null> {
  await refreshKnownValidators();
  if (running || now - lastRun < 60_000) return null;
  running = true;
  lastRun = now;
  const lock = await database.connect().catch(() => null);
  try {
    if (!lock) return null;
    const got = await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(424242) AS ok");
    if (!got.rows[0]?.ok) return null;
    try {
      const since = await ensureTables();
      const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim().toLowerCase();
      const decimals = getFeeTokenDecimals();
      if (!manager || decimals === null) return null;
      const markets = await settleMarkets(manager, since, decimals);
      const votes = await creditValidatorVotes(manager, since);
      const quick = await runQuickRoundsPoints((wallet, key, points, metadata) => credit(wallet, "QUICK_ROUND", key, points, metadata))
        .catch((error) => { console.warn("Quick Rounds points skipped:", error instanceof Error ? error.message : "unknown error"); return 0; });
      const boosts = await applyBooster(since);
      await refreshEarlyTesters(now).catch((error) => console.warn("Early testers skipped:", error instanceof Error ? error.message : "unknown error"));
      if (markets + votes + quick + boosts > 0) console.log(`Points: ${markets} market(s) settled, ${votes} validator vote(s), ${quick} Quick Round award(s), ${boosts} booster award(s).`);
      return { markets, votes, quick, boosts };
    } finally {
      await lock.query("SELECT pg_advisory_unlock(424242)").catch(() => undefined);
    }
  } catch (error) {
    console.warn("Points engine run skipped:", error instanceof Error ? error.message : "unknown error");
    return null;
  } finally {
    lock?.release();
    running = false;
  }
}

/** Owner correction: add or remove points (for abuse). Recorded with the reason and who made it. */
export async function adjustPoints(input: { wallet: string; points: number; reason: string; by: string }): Promise<void> {
  const wallet = input.wallet.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) throw new Error("A valid wallet address is required.");
  if (!Number.isInteger(input.points) || input.points === 0 || Math.abs(input.points) > 100_000) throw new Error("Points must be a whole number, not 0, at most 100,000 either way.");
  const reason = input.reason.trim().slice(0, 300);
  if (!reason) throw new Error("A reason is required.");
  await database.query(
    `INSERT INTO leaderboard_point_events (wallet_address, event_type, event_key, points, metadata)
     VALUES ($1, 'ADJUSTMENT', $2, $3, $4::jsonb)`,
    [wallet, `adjust:${wallet}:${Date.now()}`, input.points, JSON.stringify({ reason, by: input.by.toLowerCase() })],
  );
}
