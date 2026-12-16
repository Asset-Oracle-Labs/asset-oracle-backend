/**
 * Pure helpers for NFL games from API-Sports American Football (v1.american-football.api-sports.io): parsing,
 * scoring a finished game, choosing which upcoming games get a market, and setting points lines from the standings.
 * Nothing here makes a network request.
 *
 * Results count overtime: a game is final at status FT (Finished) or AOT (After Overtime), and the total score
 * includes overtime. NFL regular-season games can end in a tie after overtime; then the home team did not win, so
 * a "Will the home team win?" market resolves NO. A cancelled or postponed game has no result, so it never
 * produces evidence (validators then handle it, and a market nobody can settle is refunded).
 */
import { utcDayKey, type FootballTeam } from "./footballDataMatches.js";
import { safeNbaLogoUrl } from "./nbaGames.js";

export const NFL_GAME_METRICS = ["home_win", "away_win", "total_points", "home_points", "away_points", "home_lead_ht", "away_lead_ht", "ht_margin"] as const;

/** Statuses of a finished game (API-Sports): Finished, and After Overtime. */
const FINISHED = new Set(["FT", "AOT"]);

export type NflGame = {
  id: number;
  kickoff: string;
  /** API-Sports short status: NS (not started), Q1–Q4, HT, OT, FT, AOT, CANC, PST. */
  status: string;
  /** "Regular Season", "Pre Season", "Post Season". */
  stage: string;
  competitionName: string;
  home: FootballTeam;
  away: FootballTeam;
  homeId?: number;
  awayId?: number;
};

/** Teams whose games draw the most interest. Matched against the full team name, whole words only. */
const BIG_NFL_TEAMS = [
  "chiefs", "eagles", "cowboys", "49ers", "bills", "ravens", "packers", "lions", "steelers", "patriots",
  "bengals", "dolphins",
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function teamId(value: unknown): number | null {
  const id = asRecord(value)?.id;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

function parseTeam(value: unknown): FootballTeam | null {
  const team = asRecord(value);
  if (!team || typeof team.name !== "string" || !team.name.trim()) return null;
  const name = team.name.trim();
  // Pro Bowl squads (AFC / NFC) are not teams: no market for them.
  if (/^(afc|nfc)$/i.test(name)) return null;
  return { name, fullName: name, crest: safeNbaLogoUrl(team.logo) };
}

/** API-Sports returns `{ response: [item] }` for a lookup and bare items inside a list; accept both. */
function itemObject(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  if (Array.isArray(root.response)) return asRecord(root.response[0]);
  return root;
}

export function parseNflGame(raw: unknown): NflGame | null {
  const item = itemObject(raw);
  const game = asRecord(item?.game);
  if (!item || !game) return null;
  const id = game.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return null;
  const date = asRecord(game.date);
  const timestamp = date?.timestamp;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const teams = asRecord(item.teams);
  const home = parseTeam(teams?.home);
  const away = parseTeam(teams?.away);
  if (!home || !away) return null;
  const status = asRecord(game.status);
  const homeId = teamId(teams?.home);
  const awayId = teamId(teams?.away);
  return {
    id,
    kickoff: new Date(timestamp * 1000).toISOString(),
    status: typeof status?.short === "string" ? status.short : "UNKNOWN",
    stage: typeof game.stage === "string" ? game.stage : "",
    competitionName: "NFL",
    home,
    away,
    ...(homeId !== null ? { homeId } : {}),
    ...(awayId !== null ? { awayId } : {}),
  };
}

/** The NFL season a date belongs to, named by its starting year: January 2027 playoffs are season 2026. */
export function nflSeasonFor(ms: number): number {
  const date = new Date(ms);
  return date.getUTCMonth() >= 2 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
}

function total(value: unknown): number | null {
  const side = asRecord(value);
  const points = side?.total;
  return typeof points === "number" && Number.isInteger(points) && points >= 0 ? points : null;
}

/**
 * The value of a metric for a finished game, overtime included; null while the result is not final (not started,
 * live, postponed, cancelled, or a score missing). home_win and away_win are 1 or 0 (a tie is 0 for both).
 */
export function nflMetricValue(raw: unknown, metric: string): number | null {
  const item = itemObject(raw);
  const game = asRecord(item?.game);
  const status = asRecord(game?.status)?.short;
  if (typeof status !== "string" || !FINISHED.has(status)) return null;
  const scores = asRecord(item?.scores);
  const home = total(scores?.home);
  const away = total(scores?.away);
  if (home === null || away === null) return null;
  switch (metric) {
    case "home_win": return home > away ? 1 : 0;
    case "away_win": return away > home ? 1 : 0;
    case "total_points": return home + away;
    case "home_points": return home;
    case "away_points": return away;
    case "home_lead_ht":
    case "away_lead_ht":
    case "ht_margin": {
      const firstHalf = (side: unknown) => {
        const record = asRecord(side);
        const q1 = record?.quarter_1, q2 = record?.quarter_2;
        return typeof q1 === "number" && typeof q2 === "number" ? q1 + q2 : null;
      };
      const h = firstHalf(scores?.home), a = firstHalf(scores?.away);
      if (h === null || a === null) return null;
      // ht_margin: home minus away at half-time ("Who will lead at half-time?"; level is refunded).
      if (metric === "ht_margin") return h - a;
      return metric === "home_lead_ht" ? (h > a ? 1 : 0) : (a > h ? 1 : 0);
    }
    default: return null;
  }
}

/** How many of the two teams are big NFL teams (0, 1 or 2). */
export function bigNflTeamCount(game: Pick<NflGame, "home" | "away">): number {
  const big = (team: FootballTeam) => BIG_NFL_TEAMS.some((name) => new RegExp(`\\b${name}\\b`).test(team.fullName.toLowerCase())) ? 1 : 0;
  return big(game.home) + big(game.away);
}

export type NflSelection = {
  now: number;
  minLeadMinutes: number;
  lookaheadHours: number;
  perDay: number;
  existingPerDay: ReadonlyMap<string, number>;
  minBigTeams: number;
  excludeIds: ReadonlySet<number>;
};

/** Upcoming regular-season and playoff games (no preseason, no Pro Bowl), big teams and earliest first, per-day cap. */
export function selectFeaturedNflGames(games: readonly NflGame[], options: NflSelection): NflGame[] {
  const earliest = options.now + options.minLeadMinutes * 60_000;
  const latest = options.now + options.lookaheadHours * 3_600_000;
  const eligible = games.filter((game) => {
    const start = Date.parse(game.kickoff);
    return game.status === "NS" && !/pre\s*season/i.test(game.stage) && start >= earliest && start <= latest &&
      !options.excludeIds.has(game.id) && bigNflTeamCount(game) >= options.minBigTeams;
  });
  const ranked = [...eligible].sort((a, b) =>
    bigNflTeamCount(b) - bigNflTeamCount(a) || Date.parse(a.kickoff) - Date.parse(b.kickoff) || a.id - b.id);
  const used = new Map(options.existingPerDay);
  const selected: NflGame[] = [];
  for (const game of ranked) {
    const day = utcDayKey(Date.parse(game.kickoff));
    const count = used.get(day) ?? 0;
    if (count >= options.perDay) continue;
    used.set(day, count + 1);
    selected.push(game);
  }
  return selected;
}

/** A team's season scoring: points scored and allowed per game. */
export type NflTeamForm = { scoredPerGame: number; allowedPerGame: number };

/** Teams need this many games played before their averages set a line. */
export const MIN_NFL_GAMES_FOR_LINE = 3;

/** Every team's scoring per game from /standings (by API-Sports team ID). Teams with too few games are left out. */
export function parseNflStandings(raw: unknown): Map<number, NflTeamForm> {
  const forms = new Map<number, NflTeamForm>();
  const list = asRecord(raw)?.response;
  if (!Array.isArray(list)) return forms;
  for (const entry of list) {
    const row = asRecord(entry);
    const id = teamId(row?.team);
    const won = row?.won, lost = row?.lost, ties = row?.ties ?? 0;
    const points = asRecord(row?.points);
    if (id === null || typeof won !== "number" || typeof lost !== "number" || typeof ties !== "number") continue;
    if (typeof points?.for !== "number" || typeof points?.against !== "number") continue;
    const games = won + lost + ties;
    if (games < MIN_NFL_GAMES_FOR_LINE) continue;
    forms.set(id, { scoredPerGame: points.for / games, allowedPerGame: points.against / games });
  }
  return forms;
}

/** Set on the nearest half point (44.2 and 44.8 both give 44.5), so the result is never exactly the line. */
function halfPoint(value: number): number {
  return Math.round(value - 0.5) + 0.5;
}

/**
 * The line for a points market, from both teams' season averages:
 *  - total_points: each team's expected score is the average of its scoring and the opponent's points allowed;
 *    the line is the two added together (realistic NFL totals: 30 to 65);
 *  - home_points / away_points: that team's expected score alone (realistic: 10 to 40).
 * Null when a team has no usable average or the number is outside the realistic range.
 */
export function nflPointsLine(metric: string, home: NflTeamForm | undefined, away: NflTeamForm | undefined): number | null {
  if (!home || !away) return null;
  const homeExpected = (home.scoredPerGame + away.allowedPerGame) / 2;
  const awayExpected = (away.scoredPerGame + home.allowedPerGame) / 2;
  const check = (value: number, min: number, max: number) => Number.isFinite(value) && value >= min && value <= max ? halfPoint(value) : null;
  switch (metric) {
    case "total_points": return check(homeExpected + awayExpected, 30, 65);
    case "home_points": return check(homeExpected, 10, 40);
    case "away_points": return check(awayExpected, 10, 40);
    default: return null;
  }
}

/**
 * Every team's scoring per game from stored final results (the data worker's NFL results), keyed by full team
 * name. Used when the standings request is refused on the free plan. Teams with too few games are left out.
 */
export function nflFormsFromResults(results: Array<{ homeTeam: string; awayTeam: string; homeScore: number; awayScore: number }>): Map<string, NflTeamForm> {
  const totals = new Map<string, { games: number; scored: number; allowed: number }>();
  const add = (team: string, scored: number, allowed: number) => {
    const entry = totals.get(team) ?? { games: 0, scored: 0, allowed: 0 };
    entry.games++; entry.scored += scored; entry.allowed += allowed;
    totals.set(team, entry);
  };
  for (const result of results) {
    if (!result.homeTeam || !result.awayTeam || !Number.isFinite(result.homeScore) || !Number.isFinite(result.awayScore)) continue;
    add(result.homeTeam, result.homeScore, result.awayScore);
    add(result.awayTeam, result.awayScore, result.homeScore);
  }
  const forms = new Map<string, NflTeamForm>();
  for (const [team, entry] of totals) {
    if (entry.games < MIN_NFL_GAMES_FOR_LINE) continue;
    forms.set(team, { scoredPerGame: entry.scored / entry.games, allowedPerGame: entry.allowed / entry.games });
  }
  return forms;
}
