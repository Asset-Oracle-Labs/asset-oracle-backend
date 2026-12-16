import { createApiSportsClient, validIsoDate } from "./apiSportsClient.js";
import { safeNbaLogoUrl } from "./nbaGames.js";
import { asRecord, plainTeam, type ExtraFixture } from "./extraSports.js";

/**
 * Rugby union games from API-Sports Rugby (v1.rugby.api-sports.io), free plan: 100 requests a day on its own
 * allowance. Games are listed by date and a market reads one game by its ID. Only the big competitions are used.
 */
export const RUGBY_SOURCE = "api-rugby";
export const RUGBY_GAME_METRICS = ["winner_margin", "ht_margin"] as const;
const client = createApiSportsClient(RUGBY_SOURCE, "https://v1.rugby.api-sports.io", "rugby");

/** Competitions with a large audience (owner, 16 Dec 2026), matched on the league name. */
const BIG_COMPETITIONS: Array<[RegExp, number]> = [
  [/world cup/i, 10],
  [/six nations/i, 9],
  [/rugby championship/i, 8],
  [/champions cup/i, 7],
  [/united rugby championship|\burc\b/i, 6],
  [/premiership/i, 6],
  [/top 14/i, 6],
  [/super rugby/i, 5],
  [/autumn nations|nations series|internationals?|test match/i, 5],
  [/currie cup/i, 3],
];

export function rugbyGamesOnDate(date: string) {
  if (!validIsoDate(date)) throw new Error("Invalid rugby date.");
  return client.get<{ response?: unknown[] }>("/games", { date });
}

export function rugbyGame(gameId: number) {
  if (!Number.isInteger(gameId) || gameId < 1) throw new Error("Invalid rugby game ID.");
  return client.get<{ response?: unknown[] }>("/games", { id: String(gameId) });
}

function gameObject(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  const list = root.response;
  if (Array.isArray(list)) return list.length === 1 ? asRecord(list[0]) : null;
  return root;
}

/** Pure: one upcoming game in a big competition, or null. */
export function parseRugbyGame(raw: unknown): ExtraFixture | null {
  const game = gameObject(raw);
  if (!game) return null;
  const id = game.id, timestamp = game.timestamp;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return null;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  if (asRecord(game.status)?.short !== "NS") return null;
  const leagueName = String(asRecord(game.league)?.name ?? "").trim();
  const big = BIG_COMPETITIONS.find(([pattern]) => pattern.test(leagueName));
  if (!big || /women|u20|under|sevens|7s\b/i.test(leagueName)) return null;
  const teams = asRecord(game.teams);
  const home = asRecord(teams?.home), away = asRecord(teams?.away);
  if (typeof home?.name !== "string" || typeof away?.name !== "string" || !home.name.trim() || !away.name.trim()) return null;
  return {
    id,
    kickoff: new Date(timestamp * 1000).toISOString(),
    competitionName: leagueName.slice(0, 80),
    home: plainTeam(home.name, safeNbaLogoUrl(home.logo)),
    away: plainTeam(away.name, safeNbaLogoUrl(away.logo)),
    priority: big[1],
    query: {},
  };
}

function score(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Pure: the result of a finished game. winner_margin is home minus away at full time (a draw is 0, refunded);
 * ht_margin is home minus away at half-time (level is 0, refunded). Null while the game is not finished.
 */
export function rugbyMetricValue(raw: unknown, metric: string): number | null {
  const game = gameObject(raw);
  const status = asRecord(game?.status)?.short;
  if (status !== "FT" && status !== "AET") return null;
  if (metric === "winner_margin") {
    const scores = asRecord(game?.scores);
    const home = score(scores?.home), away = score(scores?.away);
    return home === null || away === null ? null : home - away;
  }
  if (metric === "ht_margin") {
    const first = asRecord(asRecord(game?.periods)?.first);
    const home = score(first?.home), away = score(first?.away);
    return home === null || away === null ? null : home - away;
  }
  return null;
}
