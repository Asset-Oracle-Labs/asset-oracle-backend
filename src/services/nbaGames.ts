/**
 * Pure helpers for NBA games from API-Sports (v2.nba.api-sports.io): parsing, scoring a finished game, and
 * picking which upcoming games deserve a market. Nothing here makes a network request.
 *
 * Every NBA game counts: preseason, regular season, play-in, playoffs and the Finals. Unlike football,
 * basketball has no draws and a game that goes to overtime is decided in overtime, so the final score
 * (overtime included) is the result.
 */
import { utcDayKey, type FootballTeam } from "./footballDataMatches.js";

/** Only these hosts are ever stored or shown, and only over https. */
const TRUSTED_LOGO_HOSTS = new Set(["crests.football-data.org", "upload.wikimedia.org", "media.api-sports.io"]);

/**
 * Team logos may come from the football crest hosts (Wikimedia) or from API-Sports' own media host, over https only.
 * The host is checked exactly. The path may hold letters from any language and common URL marks (commas, plus
 * signs and so on), because some team logos (such as Portland's) use them; spaces, quotes and angle brackets are never allowed.
 */
export function safeNbaLogoUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 300 || /[\s<>"'`\\]/u.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !TRUSTED_LOGO_HOSTS.has(url.hostname)) return null;
  return /^\/[\p{L}\p{N}_.\/%()+,~@:!&=-]*$/u.test(url.pathname) ? value : null;
}

export const NBA_GAME_METRICS = [
  "home_win", "away_win", "total_points",
  // Milestone 3 match card: a team's points, first-half points (both teams), and overtime (1 or 0).
  "home_points", "away_points", "first_half_points", "overtime",
] as const;

export type NbaGame = {
  id: number;
  kickoff: string;
  /** API-Sports status text: "Scheduled", "In Play", "Finished", ... */
  status: string;
  competitionName: string;
  home: FootballTeam;
  away: FootballTeam;
  /** API-Sports team IDs, used to look up each team's season scoring for the points line. */
  homeId?: number;
  awayId?: number;
};

/** Teams whose games people most want to predict. Matched against the team's nickname or full name. */
const BIG_NBA_TEAMS = [
  "lakers", "warriors", "celtics", "knicks", "bulls", "heat", "mavericks", "nuggets", "suns", "bucks",
  "76ers", "thunder", "spurs", "cavaliers", "timberwolves", "rockets", "clippers", "nets",
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseTeam(value: unknown): FootballTeam | null {
  const team = asRecord(value);
  if (!team || typeof team.name !== "string" || !team.name.trim()) return null;
  const fullName = team.name.trim();
  // All-Star and similar exhibition squads are not franchises: no market for them.
  if (/^team\s/i.test(fullName)) return null;
  const nickname = typeof team.nickname === "string" ? team.nickname.trim() : "";
  return { name: nickname || fullName, fullName, crest: safeNbaLogoUrl(team.logo) };
}

/** API-Sports returns `{ response: [game] }` for a lookup and a bare game inside a list; accept both. */
function gameObject(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  if (Array.isArray(root.response)) return asRecord(root.response[0]);
  return root;
}

export function parseNbaGame(raw: unknown): NbaGame | null {
  const game = gameObject(raw);
  if (!game) return null;
  const id = game.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return null;
  const date = asRecord(game.date);
  const start = date?.start;
  if (typeof start !== "string" || !Number.isFinite(Date.parse(start))) return null;
  const teams = asRecord(game.teams);
  const home = parseTeam(teams?.home);
  const away = parseTeam(teams?.visitors);
  if (!home || !away) return null;
  const status = asRecord(game.status);
  const homeId = teamId(teams?.home);
  const awayId = teamId(teams?.visitors);
  return {
    id,
    kickoff: new Date(start).toISOString(),
    status: typeof status?.long === "string" ? status.long : "Unknown",
    competitionName: "NBA",
    home,
    away,
    ...(homeId !== null ? { homeId } : {}),
    ...(awayId !== null ? { awayId } : {}),
  };
}

function teamId(value: unknown): number | null {
  const id = asRecord(value)?.id;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

/** The NBA season a date belongs to, named by its starting year: November 2026 is season 2026 (2026-27). */
export function nbaSeasonFor(ms: number): number {
  const date = new Date(ms);
  return date.getUTCMonth() >= 8 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
}

/** A team needs this many games played before its average is trusted to set a points line. */
export const MIN_GAMES_FOR_POINTS_LINE = 3;

/**
 * A team's average points per game this season, from API-Sports /teams/statistics. Null when the reply is
 * missing the numbers or the team has played fewer than MIN_GAMES_FOR_POINTS_LINE games.
 */
export function parseTeamPointsPerGame(raw: unknown): number | null {
  const root = asRecord(raw);
  const stats = Array.isArray(root?.response) ? asRecord(root!.response[0]) : asRecord(root?.response) ?? root;
  const games = stats?.games;
  const total = stats?.points;
  if (typeof games !== "number" || typeof total !== "number" || !Number.isFinite(games) || !Number.isFinite(total)) return null;
  if (games < MIN_GAMES_FOR_POINTS_LINE || total <= 0) return null;
  const average = total / games;
  return average >= 70 && average <= 160 ? average : null;
}

/**
 * The over/under line for one game: both teams' season scoring averages added together and set on the nearest
 * half point (231.2 and 231.8 both give 231.5), so the result is never a push.
 */
export function totalPointsLine(homePointsPerGame: number, awayPointsPerGame: number): number | null {
  const sum = homePointsPerGame + awayPointsPerGame;
  if (!Number.isFinite(sum) || sum < 150 || sum > 300) return null;
  return Math.round(sum - 0.5) + 0.5;
}

function points(value: unknown): number | null {
  const side = asRecord(value);
  const total = side?.points;
  return typeof total === "number" && Number.isInteger(total) && total >= 0 ? total : null;
}

/**
 * 1 or 0 (or the points total) for a finished game, null while the result is not final.
 * A null value means "no evidence yet": the game is live, postponed or the score is missing.
 */
export function nbaMetricValue(raw: unknown, metric: string): number | null {
  const game = gameObject(raw);
  if (!game) return null;
  const status = asRecord(game.status);
  if (status?.long !== "Finished") return null;
  const scores = asRecord(game.scores);
  const home = points(scores?.home);
  const away = points(scores?.visitors);
  if (home === null || away === null || home === away) return null;
  switch (metric) {
    case "home_win": return home > away ? 1 : 0;
    case "away_win": return away > home ? 1 : 0;
    case "total_points": return home + away;
    case "home_points": return home;
    case "away_points": return away;
    case "first_half_points": {
      const h = quarters(scores?.home), a = quarters(scores?.visitors);
      return h && a && h.length >= 2 && a.length >= 2 ? h[0] + h[1] + a[0] + a[1] : null;
    }
    case "overtime": {
      const h = quarters(scores?.home);
      return h ? (h.length > 4 ? 1 : 0) : null;
    }
    default: return null;
  }
}

/** The quarter scores (and overtime periods) of one side, from API-Sports' linescore. */
function quarters(value: unknown): number[] | null {
  const lines = asRecord(value)?.linescore;
  if (!Array.isArray(lines) || lines.length < 4) return null;
  const out = lines.map((item) => Number(item));
  return out.every((item) => Number.isInteger(item) && item >= 0) ? out : null;
}

/** Pure: lines for a team's points (its average) and the first half (half of both averages), nearest half point. */
export function nbaTeamLine(metric: string, homePpg: number, awayPpg: number): number | null {
  const half = (value: number) => Math.round(value - 0.5) + 0.5;
  if (!Number.isFinite(homePpg) || !Number.isFinite(awayPpg) || homePpg < 70 || awayPpg < 70 || homePpg > 150 || awayPpg > 150) return null;
  if (metric === "home_points") return half(homePpg);
  if (metric === "away_points") return half(awayPpg);
  if (metric === "first_half_points") return half((homePpg + awayPpg) / 2);
  return metric === "total_points" ? totalPointsLine(homePpg, awayPpg) : null;
}

/** How many of the two teams are big NBA teams (0, 1 or 2). */
export function bigNbaTeamCount(game: Pick<NbaGame, "home" | "away">): number {
  const names = (team: FootballTeam) => `${team.name} ${team.fullName}`.toLowerCase();
  // Whole words only: "nets" must not match "Hornets".
  const big = (team: FootballTeam) => BIG_NBA_TEAMS.some((name) => new RegExp(`\\b${name}\\b`).test(names(team))) ? 1 : 0;
  return big(game.home) + big(game.away);
}

export type GameSelection = {
  now: number;
  /** Games starting sooner than this are skipped: reviewers need time to approve and publish. */
  minLeadMinutes: number;
  lookaheadHours: number;
  /** The most games any one UTC tip-off day may have. */
  perDay: number;
  /** Games already counted for each tip-off day ("YYYY-MM-DD"), so a later run only fills what is left. */
  existingPerDay: ReadonlyMap<string, number>;
  /** A game needs at least this many big teams (0 means every game qualifies). */
  minBigTeams: number;
  /** Games that already have a market candidate. */
  excludeIds: ReadonlySet<number>;
};

export function selectFeaturedGames(games: readonly NbaGame[], options: GameSelection): NbaGame[] {
  const earliest = options.now + options.minLeadMinutes * 60_000;
  const latest = options.now + options.lookaheadHours * 3_600_000;
  const eligible = games.filter((game) => {
    const start = Date.parse(game.kickoff);
    return game.status === "Scheduled" && start >= earliest && start <= latest &&
      !options.excludeIds.has(game.id) && bigNbaTeamCount(game) >= options.minBigTeams;
  });
  const ranked = [...eligible].sort((a, b) =>
    bigNbaTeamCount(b) - bigNbaTeamCount(a) || Date.parse(a.kickoff) - Date.parse(b.kickoff) || a.id - b.id);
  const used = new Map(options.existingPerDay);
  const selected: NbaGame[] = [];
  for (const game of ranked) {
    const day = utcDayKey(Date.parse(game.kickoff));
    const count = used.get(day) ?? 0;
    if (count >= options.perDay) continue;
    used.set(day, count + 1);
    selected.push(game);
  }
  return selected;
}
