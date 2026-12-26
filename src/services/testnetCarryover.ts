import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { TESTNET_POINTS_SNAPSHOT } from "../config/testnetPoints.js";
import { isTeamWallet, refreshKnownValidators } from "./referralEligibility.js";

/**
 * Testnet points on mainnet (owner's decision, 19 Dec 2026). On mainnet, each wallet in src/config/testnetPoints.ts
 * gets one TESTNET_CARRYOVER points event with its testnet total. It counts toward all-time points and the tier, but
 * never toward a season board, the daily cap or the holder booster (pointsStore and pointsEngine leave it out).
 *
 * Runs at every mainnet start and makes the table match the list: new wallets are added, changed totals are updated,
 * and wallets taken off the list lose their carried points. Team wallets (owner, validators, market creators,
 * Support admins) get nothing, as with every other kind of points. Testnet and other networks are never touched.
 */

export const CARRYOVER_EVENT_TYPE = "TESTNET_CARRYOVER";

export type CarryoverPlan = { upsert: Array<{ wallet: string; points: number }>; keep: string[] };

/** Pure: which wallets get carried points (team wallets and anything not above zero are left out). */
export function carryoverPlan(snapshot: ReadonlyMap<string, number>, isTeam: (wallet: string) => boolean): CarryoverPlan {
  const upsert = [...snapshot]
    .map(([wallet, points]) => ({ wallet: wallet.toLowerCase(), points }))
    .filter(({ wallet, points }) => /^0x[0-9a-f]{40}$/.test(wallet) && Number.isInteger(points) && points > 0 && !isTeam(wallet));
  return { upsert, keep: upsert.map((entry) => entry.wallet) };
}

/**
 * Mainnet only. Makes the carried points match `snapshot` (the list in src/config/testnetPoints.ts unless another is
 * given). Returns how many wallets hold carried points afterwards, or null when nothing ran.
 */
export async function applyTestnetPointsCarryover(
  network: { name: string } = NETWORK,
  snapshot: ReadonlyMap<string, number> = TESTNET_POINTS_SNAPSHOT,
  source = "the list in the code",
): Promise<number | null> {
  if (network.name !== "mainnet") return null;
  await refreshKnownValidators();
  const plan = carryoverPlan(snapshot, isTeamWallet);
  for (const { wallet, points } of plan.upsert) {
    await database.query(
      `INSERT INTO leaderboard_point_events (wallet_address, event_type, event_key, points, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_type, event_key) DO UPDATE SET points = EXCLUDED.points, metadata = EXCLUDED.metadata
       WHERE leaderboard_point_events.points IS DISTINCT FROM EXCLUDED.points`,
      [wallet, CARRYOVER_EVENT_TYPE, `testnet:${wallet}`, points, JSON.stringify({ source: "testnet", testnetPoints: points })],
    );
  }
  const removed = await database.query(
    "DELETE FROM leaderboard_point_events WHERE event_type = $1 AND NOT (lower(wallet_address::text) = ANY($2::text[]))",
    [CARRYOVER_EVENT_TYPE, plan.keep],
  );
  const total = plan.upsert.reduce((sum, entry) => sum + entry.points, 0);
  console.log(`Testnet points on mainnet (${source}): ${plan.upsert.length} wallet(s), ${total} point(s) in all${removed.rowCount ? `, ${removed.rowCount} removed` : ""}.`);
  return plan.upsert.length;
}

/**
 * Automatic sync (owner, 26 Dec 2026: "I need the points on mainnet to update automatically"). The testnet backend
 * publishes every wallet's all-time testnet points (GET /api/referrals/points-export); mainnet reads it every
 * TESTNET_POINTS_SYNC_MINUTES (10) and makes the carried points match, so points earned on testnet show on mainnet
 * within minutes instead of waiting for the list in the code to be copied again.
 *
 * - TESTNET_POINTS_SYNC=off stops it; mainnet then keeps the list in the code (applied at every start).
 * - TESTNET_POINTS_SYNC_URL changes the testnet backend's address.
 * - A reply that can't be read, isn't from testnet, or is empty changes nothing, so a testnet outage never wipes
 *   anyone's carried points. Each wallet counts at most MAX_SYNCED_POINTS, and at most MAX_SYNCED_WALLETS wallets.
 * - Team wallets on mainnet still get nothing (carryoverPlan).
 */
export const DEFAULT_TESTNET_POINTS_SYNC_URL = "https://asset-oracle-testnet-backend.onrender.com";
export const MAX_SYNCED_POINTS = 1_000_000;
export const MAX_SYNCED_WALLETS = 10_000;

export type TestnetPointsExport = { network: "testnet"; generatedAt: string; wallets: Array<[wallet: string, points: number]> };

/** Pure: reads the testnet export. Returns the wallet → points map, or null when the reply can't be trusted. */
export function parseTestnetPointsExport(body: unknown): Map<string, number> | null {
  if (!body || typeof body !== "object") return null;
  const value = body as { network?: unknown; wallets?: unknown };
  if (value.network !== "testnet" || !Array.isArray(value.wallets)) return null;
  if (value.wallets.length === 0 || value.wallets.length > MAX_SYNCED_WALLETS) return null;
  const map = new Map<string, number>();
  for (const entry of value.wallets) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [wallet, points] = entry as [unknown, unknown];
    if (typeof wallet !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) return null;
    if (typeof points !== "number" || !Number.isInteger(points) || points <= 0) return null;
    const key = wallet.toLowerCase();
    map.set(key, Math.min(MAX_SYNCED_POINTS, (map.get(key) ?? 0) + points));
  }
  return map;
}

export type TestnetPointsSyncSettings = { enabled: boolean; url: string; everyMs: number };

/** Pure: the sync's settings from the environment. */
export function testnetPointsSyncSettings(env: NodeJS.ProcessEnv = process.env): TestnetPointsSyncSettings {
  const switchValue = env.TESTNET_POINTS_SYNC?.trim().toLowerCase();
  const enabled = !(switchValue === "off" || switchValue === "false" || switchValue === "0");
  const url = (env.TESTNET_POINTS_SYNC_URL?.trim() || DEFAULT_TESTNET_POINTS_SYNC_URL).replace(/\/+$/, "");
  const minutes = Number(env.TESTNET_POINTS_SYNC_MINUTES);
  const everyMinutes = Number.isFinite(minutes) && minutes >= 2 && minutes <= 1440 ? Math.floor(minutes) : 10;
  return { enabled: enabled && /^https:\/\//.test(url), url, everyMs: everyMinutes * 60_000 };
}

let lastSync: { at: string; ok: boolean; wallets: number | null; message: string } | null = null;

/** What the last sync did, for logs and health. */
export function testnetPointsSyncStatus() {
  return lastSync;
}

/** One sync: read the testnet export and apply it. Never throws. */
export async function syncTestnetPointsOnce(
  settings: TestnetPointsSyncSettings = testnetPointsSyncSettings(),
  network: { name: string } = NETWORK,
  fetcher: typeof fetch = fetch,
): Promise<number | null> {
  if (network.name !== "mainnet" || !settings.enabled) return null;
  const at = new Date().toISOString();
  try {
    const response = await fetcher(`${settings.url}/api/referrals/points-export`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`testnet answered HTTP ${response.status}`);
    const snapshot = parseTestnetPointsExport(await response.json());
    if (!snapshot) throw new Error("testnet's points list could not be read, so nothing changed");
    const wallets = await applyTestnetPointsCarryover(network, snapshot, "synced from testnet");
    lastSync = { at, ok: true, wallets, message: "synced" };
    return wallets;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    if (!lastSync || lastSync.ok || lastSync.message !== message) console.warn(`Testnet points sync skipped (carried points unchanged): ${message}`);
    lastSync = { at, ok: false, wallets: null, message };
    return null;
  }
}

/** Mainnet only: sync now, then every few minutes. */
export function startTestnetPointsSync(network: { name: string } = NETWORK, env: NodeJS.ProcessEnv = process.env): boolean {
  const settings = testnetPointsSyncSettings(env);
  if (network.name !== "mainnet") return false;
  if (!settings.enabled) {
    console.log("Testnet points sync is off (TESTNET_POINTS_SYNC); mainnet keeps the list in the code.");
    return false;
  }
  void syncTestnetPointsOnce(settings, network);
  const timer = setInterval(() => void syncTestnetPointsOnce(settings, network), settings.everyMs);
  timer.unref();
  console.log(`Testnet points sync on: every ${settings.everyMs / 60_000} minutes from ${settings.url}.`);
  return true;
}

/**
 * Testnet only: every wallet's all-time points, for mainnet's sync. Team wallets are left out, as on the boards.
 * Returns null off testnet.
 */
export async function testnetPointsExport(network: { name: string } = NETWORK): Promise<TestnetPointsExport | null> {
  if (network.name !== "testnet") return null;
  await refreshKnownValidators();
  const rows = await database.query<{ wallet: string; points: string }>(
    `SELECT lower(wallet_address::text) AS wallet, SUM(points)::text AS points
       FROM leaderboard_point_events
      GROUP BY lower(wallet_address::text)
     HAVING SUM(points) > 0
      ORDER BY SUM(points) DESC, lower(wallet_address::text) ASC
      LIMIT $1`,
    [MAX_SYNCED_WALLETS],
  );
  const wallets = rows.rows
    .filter((row) => !isTeamWallet(row.wallet))
    .map((row) => [row.wallet, Math.min(MAX_SYNCED_POINTS, Number(row.points))] as [string, number]);
  return { network: "testnet", generatedAt: new Date().toISOString(), wallets };
}
