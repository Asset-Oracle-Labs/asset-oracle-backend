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

/** Mainnet only. Returns how many wallets hold carried points afterwards, or null when nothing ran. */
export async function applyTestnetPointsCarryover(network: { name: string } = NETWORK): Promise<number | null> {
  if (network.name !== "mainnet") return null;
  await refreshKnownValidators();
  const plan = carryoverPlan(TESTNET_POINTS_SNAPSHOT, isTeamWallet);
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
  console.log(`Testnet points on mainnet: ${plan.upsert.length} wallet(s), ${total} point(s) in all${removed.rowCount ? `, ${removed.rowCount} removed` : ""}.`);
  return plan.upsert.length;
}
