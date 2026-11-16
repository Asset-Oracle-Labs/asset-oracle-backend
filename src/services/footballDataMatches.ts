/**
 * Pure helpers for football-data.org matches: parsing, scoring a finished match, and picking which
 * upcoming matches deserve a market. Nothing here makes a network request.
 */

/** Competitions available on football-data.org's free plan that a template may ask for. */
export const FOOTBALL_DATA_COMPETITION_CODES = [
  "PL", "PD", "SA", "BL1", "FL1", "CL", "ELC", "DED", "PPL", "BSA", "EC", "WC",
] as const;
export type FootballDataCompetitionCode = typeof FOOTBALL_DATA_COMPETITION_CODES[number];

/** Which competition matters more when two matches are otherwise equally attractive. */
const COMPETITION_PRIORITY: Record<string, number> = {
  WC: 7, EC: 7, CL: 6, PL: 5, PD: 4, SA: 3, BL1: 3, FL1: 2,
};

/** Competitions whose matches always get the basic market, even without a big club. */
const ALWAYS_FEATURED_COMPETITIONS = ["CL", "WC", "EC"];

/** Clubs whose matches people most want to predict. Matched against the team's name. */
const BIG_CLUBS = [
  "arsenal", "chelsea", "liverpool", "manchester city", "manchester united", "tottenham", "newcastle", "aston villa",
  "real madrid", "barcelona", "atlético", "atletico", "athletic club", "villarreal", "valencia", "sevilla", "real betis",
  "bayern", "dortmund", "leverkusen",
  "juventus", "internazionale", "inter milan", "milan", "napoli", "roma", "lazio", "atalanta",
  "paris saint-germain", "psg", "marseille",
];

export const FOOTBALL_MATCH_METRICS = ["home_win", "away_win", "draw", "total_goals", "both_teams_score"] as const;

export type FootballTeam = { name: string; fullName: string; crest: string | null };
export type FootballMatch = {
  id: number;
  kickoff: string;
  status: string;
  competitionCode: string;
  competitionName: string;
  home: FootballTeam;
  away: FootballTeam;
};

const SAFE_CREST = /^https:\/\/(crests\.football-data\.org|upload\.wikimedia\.org)\/[A-Za-z0-9_./%()-]+$/;

/** Only crest links from the two hosts football-data.org uses are ever stored or shown. */
export function safeCrestUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 300) return null;
  return SAFE_CREST.test(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseTeam(value: unknown): FootballTeam | null {
  const team = asRecord(value);
  if (!team || typeof team.name !== "string" || !team.name.trim()) return null;
  const fullName = team.name.trim();
  const short = typeof team.shortName === "string" ? team.shortName.trim() : "";
  return { name: short || fullName, fullName, crest: safeCrestUrl(team.crest) };
}

/** football-data.org returns a match either bare or inside a `match` field; accept both. */
function matchObject(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  return asRecord(root.match) ?? root;
}

export function parseFootballDataMatch(raw: unknown): FootballMatch | null {
  const match = matchObject(raw);
  if (!match) return null;
  const id = match.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return null;
  if (typeof match.utcDate !== "string" || !Number.isFinite(Date.parse(match.utcDate))) return null;
  const home = parseTeam(match.homeTeam);
  const away = parseTeam(match.awayTeam);
  if (!home || !away) return null;
  const competition = asRecord(match.competition);
  return {
    id,
    kickoff: new Date(match.utcDate).toISOString(),
    status: typeof match.status === "string" ? match.status : "UNKNOWN",
    competitionCode: typeof competition?.code === "string" ? competition.code : "",
    competitionName: typeof competition?.name === "string" ? competition.name : "",
    home,
    away,
  };
}

type Goals = { home: number; away: number };

function goals(value: unknown): Goals | null {
  const record = asRecord(value);
  if (!record) return null;
  const { home, away } = record;
  return typeof home === "number" && typeof away === "number" && Number.isInteger(home) && Number.isInteger(away) &&
    home >= 0 && away >= 0 ? { home, away } : null;
}

/**
 * The score after regular time (90 minutes plus stoppage). A match that went to extra time or penalties
 * only counts when the provider states the regular-time score separately; otherwise it is not guessed.
 */
export function regularTimeScore(raw: unknown): Goals | null {
  const match = matchObject(raw);
  const score = asRecord(match?.score);
  if (!score) return null;
  const regular = goals(score.regularTime);
  if (regular) return regular;
  return score.duration === "REGULAR" ? goals(score.fullTime) : null;
}

/** 1 or 0 for a finished match, null while the result is not final. A null value means "no evidence yet". */
export function footballDataMetricValue(raw: unknown, metric: string): number | null {
  const match = matchObject(raw);
  if (!match || match.status !== "FINISHED") return null;
  const score = regularTimeScore(raw);
  if (!score) return null;
  switch (metric) {
    case "home_win": return score.home > score.away ? 1 : 0;
    case "away_win": return score.away > score.home ? 1 : 0;
    case "draw": return score.home === score.away ? 1 : 0;
    case "total_goals": return score.home + score.away;
    case "both_teams_score": return score.home > 0 && score.away > 0 ? 1 : 0;
    default: return null;
  }
}

/** How many of the two teams are big clubs (0, 1 or 2). */
export function bigClubCount(match: Pick<FootballMatch, "home" | "away">): number {
  const names = (team: FootballTeam) => `${team.name} ${team.fullName}`.toLowerCase();
  const big = (team: FootballTeam) => BIG_CLUBS.some((club) => names(team).includes(club)) ? 1 : 0;
  return big(match.home) + big(match.away);
}

/** Higher means a more interesting match: big clubs first, then the more popular competition. */
export function featuredScore(match: FootballMatch): number {
  return bigClubCount(match) * 10 + (COMPETITION_PRIORITY[match.competitionCode] ?? 1);
}

/** "2026-11-21": the UTC kickoff day, used to give each match day its own quota. */
export function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export type MatchSelection = {
  now: number;
  /** Matches starting sooner than this are skipped: reviewers need time to approve and publish. */
  minLeadMinutes: number;
  lookaheadHours: number;
  /** The most matches any one UTC kickoff day may have. */
  perDay: number;
  /** Matches already counted for each kickoff day ("YYYY-MM-DD"), so a later run only fills what is left. */
  existingPerDay: ReadonlyMap<string, number>;
  /** A match needs at least this many big clubs; a Champions League or international-tournament match counts when this is 1 or less. */
  minBigClubs: number;
  /** Matches that already have a market candidate. */
  excludeIds: ReadonlySet<number>;
};

export function selectFeaturedMatches(matches: readonly FootballMatch[], options: MatchSelection): FootballMatch[] {
  const earliest = options.now + options.minLeadMinutes * 60_000;
  const latest = options.now + options.lookaheadHours * 3_600_000;
  const eligible = matches.filter((match) => {
    const start = Date.parse(match.kickoff);
    if (!((match.status === "SCHEDULED" || match.status === "TIMED") &&
      start >= earliest && start <= latest && !options.excludeIds.has(match.id))) return false;
    return bigClubCount(match) >= options.minBigClubs ||
      (options.minBigClubs <= 1 && ALWAYS_FEATURED_COMPETITIONS.includes(match.competitionCode));
  });
  const ranked = [...eligible].sort((a, b) =>
    featuredScore(b) - featuredScore(a) || Date.parse(a.kickoff) - Date.parse(b.kickoff) || a.id - b.id);
  const used = new Map(options.existingPerDay);
  const selected: FootballMatch[] = [];
  for (const match of ranked) {
    const day = utcDayKey(Date.parse(match.kickoff));
    const count = used.get(day) ?? 0;
    if (count >= options.perDay) continue;
    used.set(day, count + 1);
    selected.push(match);
  }
  return selected;
}

/** "Sat 22 Nov 2026, 15:00 UTC" */
export function formatKickoff(kickoffIso: string): string {
  const date = new Date(kickoffIso);
  const day = date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
  return `${day.replace(",", "")}, ${time} UTC`;
}

/** Fill {{homeTeam}}, {{awayTeam}}, {{competition}} and {{kickoff}} in a template's wording. */
export function fillMatchText(text: string, match: Pick<FootballMatch, "home" | "away" | "competitionName" | "kickoff">): string {
  return text
    .replaceAll("{{homeTeam}}", match.home.name)
    .replaceAll("{{awayTeam}}", match.away.name)
    .replaceAll("{{competition}}", match.competitionName || "football")
    .replaceAll("{{kickoff}}", formatKickoff(match.kickoff));
}
