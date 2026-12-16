import { createApiSportsClient, validIsoDate } from "./apiSportsClient.js";
import { safeNbaLogoUrl } from "./nbaGames.js";
import { asRecord, plainTeam, type ExtraFixture } from "./extraSports.js";

/**
 * UFC fights from API-Sports MMA (v1.mma.api-sports.io), free plan: 100 requests a day on its own allowance.
 * Fights are listed by date (one request per day of the look-ahead) and a market reads one fight by its ID.
 * Only UFC cards are used, and only the biggest fights of each card (main event and co-main first).
 */
export const MMA_SOURCE = "api-mma";
export const MMA_FIGHT_METRICS = ["winner_side"] as const;
const client = createApiSportsClient(MMA_SOURCE, "https://v1.mma.api-sports.io", "UFC / MMA");

export function mmaFightsOnDate(date: string) {
  if (!validIsoDate(date)) throw new Error("Invalid MMA date.");
  return client.get<{ response?: unknown[] }>("/fights", { date });
}

export function mmaFight(fightId: number) {
  if (!Number.isInteger(fightId) || fightId < 1) throw new Error("Invalid MMA fight ID.");
  return client.get<{ response?: unknown[] }>("/fights", { id: String(fightId) });
}

function fightObject(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  const list = root.response;
  if (Array.isArray(list)) return list.length === 1 ? asRecord(list[0]) : null;
  return root;
}

function fighter(value: unknown) {
  const record = asRecord(value);
  return record && typeof record.name === "string" && record.name.trim() ? record : null;
}

/** Pure: one upcoming UFC fight, or null for other promotions, missing fighters or a bad time. */
export function parseMmaFight(raw: unknown): ExtraFixture | null {
  const fight = fightObject(raw);
  if (!fight) return null;
  const id = fight.id;
  const timestamp = fight.timestamp;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return null;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const event = typeof fight.slug === "string" ? fight.slug.trim() : "";
  if (!/^ufc\b/i.test(event)) return null;
  const status = asRecord(fight.status)?.short;
  if (status !== "NS") return null;
  const fighters = asRecord(fight.fighters);
  const first = fighter(fighters?.first);
  const second = fighter(fighters?.second);
  if (!first || !second) return null;
  const isMain = fight.is_main === true;
  return {
    id,
    kickoff: new Date(timestamp * 1000).toISOString(),
    competitionName: event.slice(0, 80),
    home: plainTeam(String(first.name), safeNbaLogoUrl(first.logo)),
    away: plainTeam(String(second.name), safeNbaLogoUrl(second.logo)),
    // Main-card fights first; later fights on a card are the bigger ones.
    priority: (isMain ? 1_000_000_000 : 0) + timestamp / 1000,
    query: {},
  };
}

/**
 * Pure: the result of a finished fight. winner_side is 1 when the first fighter won, -1 when the second won, and 0
 * for a draw or no contest (refunded). Null while the fight is not finished or was cancelled.
 */
export function mmaMetricValue(raw: unknown, metric: string): number | null {
  if (metric !== "winner_side") return null;
  const fight = fightObject(raw);
  const status = asRecord(fight?.status)?.short;
  if (status !== "FT") return null;
  const fighters = asRecord(fight?.fighters);
  const first = asRecord(fighters?.first), second = asRecord(fighters?.second);
  if (!first || !second) return null;
  if (first.winner === true && second.winner !== true) return 1;
  if (second.winner === true && first.winner !== true) return -1;
  if (first.winner === false && second.winner === false) return 0;
  return null;
}
