/**
 * Pure helpers for tennis matches from the Live Tennis API: parsing, settling a finished match, choosing which
 * upcoming matches get a market, and the total-games line. Nothing here makes a network request.
 *
 * Settlement rules (stated in every market's description):
 *  - Match winner: the official winner. A retirement counts: the player who retired loses. A walkover (the match
 *    was never played) settles nothing, so the bot records no evidence and validators handle it.
 *  - Total games and deciding set: only a match played to its end counts. A retirement, walkover, cancellation or
 *    a result the API cannot determine records no evidence.
 * Player 1 is shown as the "home" side and player 2 as the "away" side, so the shared match fields work as for
 * football, NBA and NFL.
 */
import { utcDayKey, type FootballTeam } from "./footballDataMatches.js";

export const TENNIS_MATCH_METRICS = ["home_win", "away_win", "total_games", "deciding_set"] as const;

export type TennisMatch = {
  id: number;
  /** Scheduled start (UTC). Tennis start times are estimates for all but the first match on a court. */
  kickoff: string;
  /** upcoming, live, completed or cancelled. */
  status: string;
  tour: "atp" | "wta" | "";
  /** "BO3" or "BO5" (empty when unknown). */
  format: string;
  tournament: string;
  round: string;
  competitionName: string;
  home: FootballTeam;
  away: FootballTeam;
  homeRanking: number | null;
  awayRanking: number | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The detail endpoint returns a bare match; a list returns `{ data: [match] }`; accept both. */
function matchObject(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  if (Array.isArray(root.data)) return asRecord(root.data[0]);
  if (asRecord(root.data)) return asRecord(root.data);
  return root;
}

function ranking(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function player(value: unknown): { team: FootballTeam; ranking: number | null } | null {
  const row = asRecord(value);
  if (!row || typeof row.name !== "string" || !row.name.trim() || row.is_doubles_team === true) return null;
  const name = row.name.trim().slice(0, 80);
  return { team: { name, fullName: name, crest: null }, ranking: ranking(row.ranking) };
}

/** ITF and Challenger events are never covered, even if a tour filter lets one through. */
function isLowerTierEvent(tournament: string): boolean {
  return /^(m|w)\d{2,3}\b/i.test(tournament) || /\b(challenger|itf|utr)\b/i.test(tournament);
}

export function parseTennisMatch(raw: unknown): TennisMatch | null {
  const match = matchObject(raw);
  if (!match || match.is_doubles === true) return null;
  const id = match.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return null;
  const scheduled = match.scheduled_time;
  if (typeof scheduled !== "string" || !Number.isFinite(Date.parse(scheduled))) return null;
  const players = asRecord(match.players);
  const p1 = player(players?.p1);
  const p2 = player(players?.p2);
  if (!p1 || !p2) return null;
  const tournament = typeof match.tournament === "string" ? match.tournament.trim().slice(0, 80) : "";
  const tour = match.tour === "atp" || match.tour === "wta" ? match.tour : "";
  return {
    id,
    kickoff: new Date(scheduled).toISOString(),
    status: typeof match.status === "string" ? match.status : "unknown",
    tour,
    format: match.format === "BO3" || match.format === "BO5" ? match.format : "",
    tournament,
    round: typeof match.round === "string" ? match.round.trim().slice(0, 60) : "",
    competitionName: tournament || (tour ? tour.toUpperCase() : "Tennis"),
    home: p1.team,
    away: p2.team,
    homeRanking: p1.ranking,
    awayRanking: p2.ranking,
  };
}

type Ending = "PLAYED" | "RETIRED" | "WALKOVER";

function ending(match: Record<string, unknown>): Ending {
  const status = typeof match.event_status === "string" ? match.event_status.toLowerCase() : "";
  if (/walk\s*-?\s*over|w\/o/.test(status)) return "WALKOVER";
  if (/retir|default/.test(status) || (typeof match.withdrew === "number")) return "RETIRED";
  return "PLAYED";
}

function intList(value: unknown): number[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isInteger(item) && item >= 0)
    ? value as number[] : null;
}

/**
 * The value of a metric for a completed match; null when there is no settled answer (not finished, cancelled,
 * walkover, a retirement for the games and sets markets, or a result the API could not determine).
 *  - home_win / away_win: 1 or 0, from the official winner (1 = player 1, 2 = player 2).
 *  - total_games: every game in the match, tiebreaks counting as one game.
 *  - deciding_set: 1 when the match went the full distance (3 sets of 3, 5 of 5), else 0.
 */
export function tennisMetricValue(raw: unknown, metric: string): number | null {
  const match = matchObject(raw);
  if (!match || match.status !== "completed") return null;
  const end = ending(match);
  if (end === "WALKOVER") return null;
  const winner = match.winner;
  if (metric === "home_win" || metric === "away_win") {
    if (winner !== 1 && winner !== 2) return null;
    return metric === "home_win" ? (winner === 1 ? 1 : 0) : (winner === 2 ? 1 : 0);
  }
  if (end === "RETIRED" || (winner !== 1 && winner !== 2)) return null;
  const score = asRecord(match.score);
  if (metric === "total_games") {
    const games = Array.isArray(score?.games) ? score!.games as unknown[] : null;
    const p1 = intList(games?.[0]);
    const p2 = intList(games?.[1]);
    if (!p1 || !p2 || p1.length === 0 || p1.length !== p2.length) return null;
    return [...p1, ...p2].reduce((sum, value) => sum + value, 0);
  }
  if (metric === "deciding_set") {
    const sets = intList(score?.sets);
    const format = match.format === "BO5" ? 5 : match.format === "BO3" ? 3 : null;
    if (!sets || sets.length !== 2 || format === null) return null;
    return sets[0] + sets[1] === format ? 1 : 0;
  }
  return null;
}

/** Best (lowest) ranking of the two players, for ordering; unranked counts as far down the list. */
function bestRanking(match: TennisMatch): number {
  return Math.min(match.homeRanking ?? 9999, match.awayRanking ?? 9999);
}

export type TennisSelection = {
  now: number;
  minLeadMinutes: number;
  lookaheadHours: number;
  perDay: number;
  existingPerDay: ReadonlyMap<string, number>;
  /** Both players must be ranked within this (e.g. 100), and at least one within half of it. */
  maxRanking: number;
  excludeIds: ReadonlySet<number>;
};

/** Upcoming ATP/WTA singles between well-ranked players, best-ranked first, with a per-day cap. */
export function selectFeaturedTennisMatches(matches: readonly TennisMatch[], options: TennisSelection): TennisMatch[] {
  const earliest = options.now + options.minLeadMinutes * 60_000;
  const latest = options.now + options.lookaheadHours * 3_600_000;
  const eligible = matches.filter((match) => {
    const start = Date.parse(match.kickoff);
    const ranks = [match.homeRanking, match.awayRanking];
    return match.status === "upcoming" && start >= earliest && start <= latest &&
      !isLowerTierEvent(match.tournament) && !options.excludeIds.has(match.id) &&
      ranks.every((rank) => rank !== null && rank <= options.maxRanking) &&
      ranks.some((rank) => rank !== null && rank <= Math.max(1, Math.floor(options.maxRanking / 2)));
  });
  const ranked = [...eligible].sort((a, b) =>
    bestRanking(a) - bestRanking(b) || Date.parse(a.kickoff) - Date.parse(b.kickoff) || a.id - b.id);
  const used = new Map(options.existingPerDay);
  const selected: TennisMatch[] = [];
  for (const match of ranked) {
    const day = utcDayKey(Date.parse(match.kickoff));
    const count = used.get(day) ?? 0;
    if (count >= options.perDay) continue;
    used.set(day, count + 1);
    selected.push(match);
  }
  return selected;
}

/**
 * The total-games line, from the match format and tour (typical totals on the main tours, on the half point so a
 * match never lands exactly on it): best of five 38.5; best of three 22.5 (ATP) or 21.5 (WTA). Null when the format
 * is unknown.
 */
export function tennisGamesLine(match: Pick<TennisMatch, "format" | "tour">): number | null {
  if (match.format === "BO5") return 38.5;
  if (match.format === "BO3") return match.tour === "wta" ? 21.5 : 22.5;
  return null;
}
