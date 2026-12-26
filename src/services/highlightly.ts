import { createHash } from "node:crypto";
import { ProviderRateLimitError, type DataSourceResult } from "./dataProviders.js";
import { validIsoDate } from "./apiSportsClient.js";
import { asRecord, plainTeam, type ExtraFixture } from "./extraSports.js";

/**
 * Highlightly (owner, 22 Dec 2026): free plan, 100 requests a day on each API, current season. Two APIs are used, on
 * one key (HIGHLIGHTLY_API_KEY, sent as x-rapidapi-key as Highlightly's own docs say):
 *  - Football API (soccer.highlightly.net): the soccer competitions football-data.org's free plan lacks: Europa League,
 *    Conference League, the FA Cup (big matches only), Nigeria's NPFL and the CAF Champions League.
 *  - NHL API (nhl.highlightly.net): NHL games for the Home page's Hockey tab.
 *  - NBA and College Basketball API (nba.highlightly.net, league NCAA): college games for the Basketball tab, the
 *    biggest few a day (the NBA itself stays on API-Sports).
 * Requests are spaced 3 seconds apart and an identical request within two minutes shares one response. Per run:
 * one league lookup per competition (cached for the process) and one request per competition per day of the look-ahead
 * for soccer (5 x 3 = 15), one per day for the NHL (3); each settled market reads its match once.
 */
export const HIGHLIGHTLY_SOCCER_SOURCE = "highlightly-soccer";
export const HIGHLIGHTLY_NHL_SOURCE = "highlightly-nhl";
/** College basketball (owner, 22 Dec 2026): NCAA games from Highlightly's NBA and College Basketball API. */
export const HIGHLIGHTLY_NCAAB_SOURCE = "highlightly-ncaab";
/** NBA games for match cards (owner, 26 Dec 2026): the same API and allowance as college basketball, league NBA. */
export const HIGHLIGHTLY_NBA_SOURCE = "highlightly-nba";
export const HIGHLIGHTLY_SOCCER_METRICS = ["home_win", "away_win", "both_teams_score", "clean_sheet"] as const;
export const HIGHLIGHTLY_NHL_METRICS = ["home_win", "away_win", "overtime"] as const;
export const HIGHLIGHTLY_NCAAB_METRICS = ["home_win", "away_win"] as const;

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5_000_000;
const MIN_REQUEST_SPACING_MS = 3_000;
const CACHE_TTL_MS = 120_000;
const BASE_URL: Record<string, string> = {
  [HIGHLIGHTLY_SOCCER_SOURCE]: "https://soccer.highlightly.net",
  [HIGHLIGHTLY_NHL_SOURCE]: "https://nhl.highlightly.net",
  [HIGHLIGHTLY_NCAAB_SOURCE]: "https://nba.highlightly.net",
  [HIGHLIGHTLY_NBA_SOURCE]: "https://nba.highlightly.net",
};

let nextRequestSlot = 0;
const responseCache = new Map<string, { expires: number; promise: Promise<DataSourceResult<unknown>> }>();

async function waitForRequestSlot(): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, nextRequestSlot);
  nextRequestSlot = start + MIN_REQUEST_SPACING_MS;
  if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
}

async function fetchOnce<T>(provider: string, url: URL): Promise<DataSourceResult<T>> {
  const key = process.env.HIGHLIGHTLY_API_KEY?.trim();
  if (!key) throw new Error("HIGHLIGHTLY_API_KEY is required for Highlightly soccer and NHL markets.");
  let lastError: unknown;
  for (let attempt = 0; attempt <= 1; attempt++) {
    await waitForRequestSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { headers: { accept: "application/json", "x-rapidapi-key": key }, signal: controller.signal });
      if (response.status === 429) throw new ProviderRateLimitError(provider);
      if (response.status >= 500 && attempt < 1) {
        lastError = new Error(`${provider} returned HTTP ${response.status}.`);
        continue;
      }
      if (!response.ok) {
        // The start of Highlightly's own answer says why (for example a plan that doesn't include this sport).
        const reason = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
        throw new Error(`${provider} returned HTTP ${response.status}${reason ? `: ${reason}` : ""}.`);
      }
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new Error(`${provider} response exceeded the 5 MB limit.`);
      let data: T;
      try { data = JSON.parse(body) as T; } catch { throw new Error(`${provider} returned an invalid JSON response.`); }
      return { provider, sourceUrl: url.toString(), retrievedAt: new Date().toISOString(), contentHash: createHash("sha256").update(body).digest("hex"), data };
    } catch (error) {
      if (error instanceof ProviderRateLimitError) throw error;
      const timedOut = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
      if (!(error instanceof TypeError || timedOut) || attempt >= 1) {
        if (timedOut) throw new Error(`${provider} request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
        throw error;
      }
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${provider} request failed.`);
}

function get<T>(provider: string, path: string, params: Record<string, string>): Promise<DataSourceResult<T>> {
  const url = new URL(`${BASE_URL[provider]}${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const now = Date.now();
  for (const [cachedKey, entry] of responseCache) if (entry.expires <= now) responseCache.delete(cachedKey);
  const cacheKey = url.toString();
  const hit = responseCache.get(cacheKey);
  if (hit) return hit.promise as Promise<DataSourceResult<T>>;
  const promise = fetchOnce<T>(provider, url);
  responseCache.set(cacheKey, { expires: now + CACHE_TTL_MS, promise });
  promise.catch(() => { if (responseCache.get(cacheKey)?.promise === promise) responseCache.delete(cacheKey); });
  return promise;
}

// ---------------------------------------------------------------- soccer competitions

export type SoccerCompetition = {
  key: string;
  /** Highlightly league names to look for (the first one it lists wins). */
  names: readonly string[];
  countryCode?: string;
  /** How much interest a match draws; higher first. */
  priority: number;
  /** FA Cup (owner, 22 Dec 2026): only matches with a big club. */
  bigClubsOnly?: boolean;
  /** Country codes or names that count as this competition's country when Highlightly is searched without one. */
  countryAliases?: readonly string[];
};

export const HIGHLIGHTLY_SOCCER_COMPETITIONS: readonly SoccerCompetition[] = [
  { key: "europa", names: ["UEFA Europa League", "Europa League"], priority: 8 },
  { key: "conference", names: ["UEFA Conference League", "UEFA Europa Conference League", "Conference League"], priority: 6 },
  // FA Cup (24 Dec 2026): searching with the GB country code found nothing, so the search also runs without a country
  // and accepts England's codes or name.
  { key: "fa-cup", names: ["FA Cup", "The FA Cup", "England FA Cup"], countryCode: "GB", countryAliases: ["GB", "GB-ENG", "EN", "ENG", "ENGLAND", "UNITED KINGDOM"], priority: 7, bigClubsOnly: true },
  { key: "npfl", names: ["NPFL", "Nigeria Premier Football League", "Premier League", "Professional League"], countryCode: "NG", priority: 6 },
  { key: "caf-cl", names: ["CAF Champions League"], priority: 7 },
];

/** England's big clubs for the FA Cup rule, matched on the team name. */
const FA_CUP_BIG_CLUBS = /\b(arsenal|aston villa|chelsea|liverpool|manchester city|man city|manchester united|man united|newcastle|tottenham|spurs)\b/i;

/** Pure: the id of the first league whose name matches one of the competition's names (and country, when given). */
export function pickLeagueId(raw: unknown, competition: SoccerCompetition): number | null {
  const root = asRecord(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(root?.data) ? root!.data as unknown[] : [];
  for (const wanted of competition.names) {
    for (const item of list) {
      const league = asRecord(item);
      if (!league || typeof league.id !== "number" || typeof league.name !== "string") continue;
      if (league.name.trim().toLowerCase() !== wanted.toLowerCase()) continue;
      const country = asRecord(league.country);
      if (competition.countryCode && !countryMatches(country, competition)) continue;
      return league.id;
    }
  }
  return null;
}

/** Pure: whether a league's country is the competition's (its code, or one of its aliases by code or name). */
function countryMatches(country: Record<string, unknown> | null, competition: SoccerCompetition): boolean {
  if (!country) return true;
  const wanted = new Set([competition.countryCode ?? "", ...(competition.countryAliases ?? [])].map((value) => value.toUpperCase()).filter(Boolean));
  const code = typeof country.code === "string" ? country.code.toUpperCase() : "";
  const name = typeof country.name === "string" ? country.name.toUpperCase() : "";
  if (!code && !name) return true;
  return wanted.has(code) || wanted.has(name);
}

const leagueIds = new Map<string, Promise<number | null>>();

/** The Highlightly league id of a competition, looked up once per process (one request per name tried). */
export function soccerLeagueId(competition: SoccerCompetition): Promise<number | null> {
  let pending = leagueIds.get(competition.key);
  if (!pending) {
    pending = (async () => {
      // With the country first; a competition with aliases is searched again without one (its aliases then decide).
      const searches: Array<{ name: string; country?: string }> = [];
      for (const name of competition.names) searches.push({ name, country: competition.countryCode });
      if (competition.countryAliases) for (const name of competition.names) searches.push({ name });
      for (const search of searches) {
        const params: Record<string, string> = { leagueName: search.name };
        if (search.country) params.countryCode = search.country;
        const answer = (await get<unknown>(HIGHLIGHTLY_SOCCER_SOURCE, "/leagues", params)).data;
        const id = pickLeagueId(answer, competition);
        if (id !== null) return id;
        console.log(`Highlightly leagues for "${search.name}"${search.country ? ` (${search.country})` : ""}: ${leagueNames(answer)}.`);
      }
      return null;
    })();
    pending.catch(() => leagueIds.delete(competition.key));
    leagueIds.set(competition.key, pending);
  }
  return pending;
}

export function soccerMatchesOn(leagueId: number, date: string) {
  if (!Number.isInteger(leagueId) || leagueId < 1 || !validIsoDate(date)) throw new Error("Invalid Highlightly soccer query.");
  return get<unknown>(HIGHLIGHTLY_SOCCER_SOURCE, "/matches", { leagueId: String(leagueId), date, timezone: "Etc/UTC", limit: "100" });
}

export function soccerMatch(matchId: number) {
  if (!Number.isInteger(matchId) || matchId < 1) throw new Error("Invalid Highlightly match ID.");
  return get<unknown>(HIGHLIGHTLY_SOCCER_SOURCE, `/matches/${matchId}`, {});
}

export function nhlGamesOn(date: string) {
  if (!validIsoDate(date)) throw new Error("Invalid NHL date.");
  return get<unknown>(HIGHLIGHTLY_NHL_SOURCE, "/matches", { league: "NHL", date, timezone: "Etc/UTC", limit: "100" });
}

export function ncaabGamesOn(date: string) {
  if (!validIsoDate(date)) throw new Error("Invalid college basketball date.");
  return get<unknown>(HIGHLIGHTLY_NCAAB_SOURCE, "/matches", { league: "NCAA", date, timezone: "Etc/UTC", limit: "100" });
}

export function ncaabGame(gameId: number) {
  if (!Number.isInteger(gameId) || gameId < 1) throw new Error("Invalid college basketball game ID.");
  return get<unknown>(HIGHLIGHTLY_NCAAB_SOURCE, `/matches/${gameId}`, {});
}

export function nbaGamesOn(date: string) {
  if (!validIsoDate(date)) throw new Error("Invalid NBA date.");
  return get<unknown>(HIGHLIGHTLY_NBA_SOURCE, "/matches", { league: "NBA", date, timezone: "Etc/UTC", limit: "100" });
}

export function nbaGame(gameId: number) {
  if (!Number.isInteger(gameId) || gameId < 1) throw new Error("Invalid NBA game ID.");
  return get<unknown>(HIGHLIGHTLY_NBA_SOURCE, `/matches/${gameId}`, {});
}

export function nhlGame(gameId: number) {
  if (!Number.isInteger(gameId) || gameId < 1) throw new Error("Invalid NHL game ID.");
  return get<unknown>(HIGHLIGHTLY_NHL_SOURCE, `/matches/${gameId}`, {});
}

// ---------------------------------------------------------------- parsing

function listOf(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const data = asRecord(raw)?.data;
  return Array.isArray(data) ? data : [];
}

/** One match from a list or a by-id answer (Highlightly's docs show the by-id answer as a one-item array). */
function matchObject(raw: unknown): Record<string, unknown> | null {
  if (Array.isArray(raw)) return raw.length === 1 ? asRecord(raw[0]) : null;
  const root = asRecord(raw);
  if (!root) return null;
  if (Array.isArray(root.data)) return root.data.length === 1 ? asRecord(root.data[0]) : null;
  return root;
}

function teamName(value: unknown): { name: string; logo: string | null } | null {
  const team = asRecord(value);
  const name = typeof team?.displayName === "string" && team.displayName.trim() ? team.displayName
    : typeof team?.name === "string" ? team.name : "";
  if (!name.trim()) return null;
  const logo = typeof team?.logo === "string" && team.logo.startsWith("https://") ? team.logo : null;
  return { name: name.trim(), logo };
}

const NOT_STARTED = /^(not started|scheduled)$/i;

/** Pure: upcoming soccer matches of one competition as fixtures (FA Cup: big clubs only). */
export function parseSoccerMatches(raw: unknown, competition: SoccerCompetition): ExtraFixture[] {
  const fixtures: ExtraFixture[] = [];
  for (const item of listOf(raw)) {
    const match = asRecord(item);
    if (!match || typeof match.id !== "number" || !Number.isInteger(match.id) || match.id <= 0) continue;
    const start = Date.parse(String(match.date ?? ""));
    if (!Number.isFinite(start)) continue;
    const state = asRecord(match.state);
    if (state && typeof state.description === "string" && !NOT_STARTED.test(state.description.trim())) continue;
    const home = teamName(match.homeTeam), away = teamName(match.awayTeam);
    if (!home || !away) continue;
    const bigClub = FA_CUP_BIG_CLUBS.test(home.name) || FA_CUP_BIG_CLUBS.test(away.name);
    if (competition.bigClubsOnly && !bigClub) continue;
    const league = asRecord(match.league);
    const leagueName = typeof league?.name === "string" && league.name.trim() ? league.name.trim() : competition.names[0];
    fixtures.push({
      id: match.id,
      kickoff: new Date(start).toISOString(),
      competitionName: leagueName.slice(0, 80),
      home: plainTeam(home.name, home.logo),
      away: plainTeam(away.name, away.logo),
      priority: competition.priority * 1_000_000_000_000 - start / 1000 + (bigClub ? 500_000_000_000 : 0),
      query: { competitionKey: competition.key },
    });
  }
  return fixtures;
}

/** Pure: upcoming NHL games as fixtures. */
export function parseNhlGames(raw: unknown): ExtraFixture[] {
  return parseLeagueGames(raw, "NHL", () => 0);
}

/**
 * College basketball has hundreds of games a week, so only games between ranked or well-known programmes rank high:
 * a game gets a point for each team on this list, and the generator keeps the few best a day.
 */
const BIG_COLLEGE_PROGRAMMES = /\b(duke|north carolina|kentucky|kansas|gonzaga|ucla|uconn|connecticut|villanova|michigan state|michigan|arizona|houston|purdue|baylor|tennessee|auburn|alabama|florida|texas|indiana|louisville|syracuse|marquette|creighton|iowa state|illinois|wisconsin|st\.? john'?s|arkansas|ohio state)\b/i;

/** Pure: upcoming college basketball games as fixtures, big programmes first. */
/** Pure: not-started NBA games in a Highlightly list answer (every game is of interest; soonest first). */
export function parseNbaGames(raw: unknown): ExtraFixture[] {
  return parseLeagueGames(raw, "NBA", () => 0);
}

export function parseNcaabGames(raw: unknown): ExtraFixture[] {
  return parseLeagueGames(raw, "NCAA", (home, away) => Number(BIG_COLLEGE_PROGRAMMES.test(home)) + Number(BIG_COLLEGE_PROGRAMMES.test(away)));
}

function parseLeagueGames(raw: unknown, wantedLeague: string, interest: (home: string, away: string) => number): ExtraFixture[] {
  const fixtures: ExtraFixture[] = [];
  for (const item of listOf(raw)) {
    const game = asRecord(item);
    if (!game || typeof game.id !== "number" || !Number.isInteger(game.id) || game.id <= 0) continue;
    const league = game.league;
    const leagueName = typeof league === "string" ? league : typeof asRecord(league)?.name === "string" ? String(asRecord(league)!.name) : wantedLeague;
    if (leagueName.trim().toUpperCase() !== wantedLeague) continue;
    const start = Date.parse(String(game.date ?? ""));
    if (!Number.isFinite(start)) continue;
    const state = asRecord(game.state);
    if (state && typeof state.description === "string" && !NOT_STARTED.test(state.description.trim())) continue;
    const home = teamName(game.homeTeam), away = teamName(game.awayTeam);
    if (!home || !away) continue;
    fixtures.push({
      id: game.id,
      kickoff: new Date(start).toISOString(),
      competitionName: wantedLeague === "NCAA" ? "College basketball" : wantedLeague,
      home: plainTeam(home.name, home.logo),
      away: plainTeam(away.name, away.logo),
      priority: interest(home.name, away.name) * 1_000_000_000_000 - start / 1000,
      query: {},
    });
  }
  return fixtures;
}

/**
 * Pure: a game's final score and its per-period scores. Highlightly gives either "3 - 1" strings (current,
 * firstPeriod...) or, for basketball, a list of period points per team (homeTeam: [..], awayTeam: [..]).
 */
export function gameScores(score: unknown): { final: [number, number]; periods: Array<[number, number]> } | null {
  const record = asRecord(score);
  if (!record) return null;
  const homeList = record.homeTeam, awayList = record.awayTeam;
  if (Array.isArray(homeList) && Array.isArray(awayList) && homeList.length === awayList.length && homeList.length > 0) {
    const numbers = (list: unknown[]) => list.map(Number);
    const home = numbers(homeList), away = numbers(awayList);
    if ([...home, ...away].some((value) => !Number.isFinite(value) || value < 0)) return null;
    const sum = (list: number[]) => list.reduce((total, value) => total + value, 0);
    return { final: [sum(home), sum(away)], periods: home.map((value, index) => [value, away[index]!] as [number, number]) };
  }
  const final = parseScore(record.current);
  if (!final) return null;
  const periods = [record.firstPeriod, record.secondPeriod, record.thirdPeriod].map(parseScore);
  return { final, periods: periods.every((period) => period !== null) ? periods as Array<[number, number]> : [] };
}

/** Pure: "3 - 1" (home - away) as two numbers, or null. */
export function parseScore(value: unknown): [number, number] | null {
  if (typeof value !== "string") return null;
  const found = /^\s*(\d{1,3})\s*-\s*(\d{1,3})\s*$/.exec(value);
  return found ? [Number(found[1]), Number(found[2])] : null;
}

/**
 * Pure: a finished soccer match's result. Regular time only: a match that went to extra time or penalties gives no
 * value, so validators settle it by hand (Highlightly's score includes extra time). Null until "Finished".
 */
export function highlightlySoccerMetricValue(raw: unknown, metric: string): number | null {
  const match = matchObject(raw);
  const state = asRecord(match?.state);
  if (String(state?.description ?? "").trim() !== "Finished") return null;
  const scores = gameScores(state?.score);
  if (!scores) return null;
  const [home, away] = scores.final;
  if (metric === "home_win") return home > away ? 1 : 0;
  if (metric === "away_win") return away > home ? 1 : 0;
  if (metric === "both_teams_score") return home > 0 && away > 0 ? 1 : 0;
  if (metric === "clean_sheet") return home === 0 || away === 0 ? 1 : 0;
  return null;
}

/**
 * Pure: a finished NHL game's result. The final score counts (overtime and shootout included); "overtime" is 1 when
 * the three regulation periods ended level. Null until "Finished".
 */
export function highlightlyNhlMetricValue(raw: unknown, metric: string): number | null {
  const game = matchObject(raw);
  const state = asRecord(game?.state);
  if (String(state?.description ?? "").trim() !== "Finished") return null;
  const scores = gameScores(state?.score);
  if (!scores) return null;
  const [home, away] = scores.final;
  if (metric === "home_win") return home > away ? 1 : home < away ? 0 : null;
  if (metric === "away_win") return away > home ? 1 : away < home ? 0 : null;
  if (metric === "overtime") {
    const regulation = scores.periods.slice(0, 3);
    if (regulation.length < 3) return null;
    const [regHome, regAway] = regulation.reduce(([h, a], [ph, pa]) => [h + ph, a + pa], [0, 0]);
    return regHome === regAway ? 1 : 0;
  }
  return null;
}

/** Pure: a finished college basketball game's winner, overtime included. Null until "Finished". */
export function highlightlyNcaabMetricValue(raw: unknown, metric: string): number | null {
  const game = matchObject(raw);
  const state = asRecord(game?.state);
  if (String(state?.description ?? "").trim() !== "Finished") return null;
  const scores = gameScores(state?.score);
  if (!scores) return null;
  const [home, away] = scores.final;
  if (home === away) return null;
  if (metric === "home_win") return home > away ? 1 : 0;
  if (metric === "away_win") return away > home ? 1 : 0;
  return null;
}

/**
 * Pure: a one-line summary of a Highlightly list answer for the generator's run log: how many items it listed and,
 * for the first one, the league and state fields as Highlightly wrote them (so a name or status mismatch shows).
 */
export function describeListing(raw: unknown): string {
  const list = listOf(raw);
  const root = asRecord(raw);
  const top = root && !Array.isArray(raw) ? ` top-level keys: ${Object.keys(root).slice(0, 10).join(", ")};` : "";
  const first = asRecord(list[0]);
  if (!first) return `0 items listed;${top}`;
  const league = first.league;
  const leagueText = typeof league === "string" ? league : JSON.stringify(asRecord(league) ? { name: asRecord(league)!.name, id: asRecord(league)!.id } : league ?? null);
  const state = asRecord(first.state);
  return `${list.length} items listed;${top} first: league=${String(leagueText).slice(0, 120)}, state=${JSON.stringify(state ? { description: state.description } : first.state ?? null).slice(0, 120)}, date=${String(first.date ?? "").slice(0, 40)}, keys: ${Object.keys(first).slice(0, 15).join(", ")}`;
}

/** Pure: the names (with country codes) of up to ten leagues in a /leagues answer, for the run log. */
export function leagueNames(raw: unknown): string {
  const names = listOf(raw).map((item) => {
    const league = asRecord(item);
    const country = asRecord(league?.country);
    return league && typeof league.name === "string" ? `${league.name}${typeof country?.code === "string" ? ` [${country.code}]` : ""}` : null;
  }).filter((name): name is string => name !== null);
  return names.length > 0 ? names.slice(0, 10).join("; ") : "none";
}
