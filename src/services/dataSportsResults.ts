/**
 * Asset Oracle Data: final sports results (football and NBA). Pure: turns provider answers into result records
 * with fingerprints, the same way data feed readings are fingerprinted.
 *
 * - Football (football-data.org): the regular-time score (90 minutes plus stoppage), the score football markets
 *   settle on. A match decided in extra time or on penalties also gives its final score and how it was decided.
 * - NBA (API-Sports): the final score, overtime included.
 * - NFL (API-Sports American Football): the final score, overtime included; a tie is recorded as a tie.
 * Only finished games are recorded.
 */
import { createHash } from "node:crypto";
import { keccak256, toBytes } from "viem";
import { parseFootballDataMatch, regularTimeScore } from "./footballDataMatches.js";
import { parseNbaGame } from "./nbaGames.js";
import { parseNflGame } from "./nflGames.js";
import { DATA_FORMAT } from "./dataFeeds.js";

export const SPORTS = ["football", "nba", "nfl"] as const;
export type Sport = typeof SPORTS[number];

export type SportResult = {
  sport: Sport;
  matchId: number;
  competition: string;
  kickoff: string;
  homeTeam: string;
  awayTeam: string;
  /** Football: regular time. NBA: final, overtime included. */
  homeScore: number;
  awayScore: number;
  /** Football only: the score after extra time or penalties when the match went beyond regular time. */
  finalHomeScore: number | null;
  finalAwayScore: number | null;
  /** "REGULAR", "EXTRA_TIME" or "PENALTY_SHOOTOUT" for football; "FINAL" for NBA; "FINAL" or "OVERTIME" for NFL. */
  decidedIn: string;
  provider: string;
  sourceUrl: string;
  retrievedAt: string;
  /** SHA-256 of the provider's record for this one game. */
  contentHash: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function recordHash(raw: unknown): string {
  return createHash("sha256").update(JSON.stringify(raw)).digest("hex");
}

/** A finished football-data.org match as a result, or null (not finished, or no regular-time score). */
export function footballResult(raw: unknown, source: { sourceUrl: string; retrievedAt: string }): SportResult | null {
  const match = parseFootballDataMatch(raw);
  if (!match || match.status !== "FINISHED") return null;
  const regular = regularTimeScore(raw);
  if (!regular) return null;
  const score = asRecord(asRecord(raw)?.score);
  const duration = typeof score?.duration === "string" ? score.duration : "REGULAR";
  const fullTime = asRecord(score?.fullTime);
  const beyondRegular = duration !== "REGULAR";
  return {
    sport: "football", matchId: match.id, competition: match.competitionName || match.competitionCode,
    kickoff: match.kickoff, homeTeam: match.home.fullName, awayTeam: match.away.fullName,
    homeScore: regular.home, awayScore: regular.away,
    finalHomeScore: beyondRegular ? integer(fullTime?.home) : null,
    finalAwayScore: beyondRegular ? integer(fullTime?.away) : null,
    decidedIn: duration, provider: "football-data", sourceUrl: source.sourceUrl, retrievedAt: source.retrievedAt,
    contentHash: recordHash(raw),
  };
}

/** A finished API-Sports NBA game as a result, or null. */
export function nbaResult(raw: unknown, source: { sourceUrl: string; retrievedAt: string }): SportResult | null {
  const game = parseNbaGame(raw);
  if (!game || game.status !== "Finished") return null;
  const scores = asRecord(asRecord(raw)?.scores);
  const home = integer(asRecord(scores?.home)?.points);
  const away = integer(asRecord(scores?.visitors)?.points);
  if (home === null || away === null || home === away) return null;
  return {
    sport: "nba", matchId: game.id, competition: "NBA", kickoff: game.kickoff,
    homeTeam: game.home.fullName, awayTeam: game.away.fullName, homeScore: home, awayScore: away,
    finalHomeScore: null, finalAwayScore: null, decidedIn: "FINAL",
    provider: "api-nba", sourceUrl: source.sourceUrl, retrievedAt: source.retrievedAt, contentHash: recordHash(raw),
  };
}

/** A finished NFL game (FT or AOT) as a result, or null. */
export function nflResult(raw: unknown, source: { sourceUrl: string; retrievedAt: string }): SportResult | null {
  const game = parseNflGame(raw);
  if (!game || (game.status !== "FT" && game.status !== "AOT")) return null;
  const scores = asRecord(asRecord(raw)?.scores);
  const home = integer(asRecord(scores?.home)?.total);
  const away = integer(asRecord(scores?.away)?.total);
  if (home === null || away === null) return null;
  return {
    sport: "nfl", matchId: game.id, competition: "NFL", kickoff: game.kickoff,
    homeTeam: game.home.fullName, awayTeam: game.away.fullName, homeScore: home, awayScore: away,
    finalHomeScore: null, finalAwayScore: null, decidedIn: game.status === "AOT" ? "OVERTIME" : "FINAL",
    provider: "api-american-football", sourceUrl: source.sourceUrl, retrievedAt: source.retrievedAt, contentHash: recordHash(raw),
  };
}

/** The exact text a result's fingerprint is the hash of. */
export function sportResultPayload(result: SportResult): string {
  return JSON.stringify({
    format: DATA_FORMAT,
    type: "sport-result",
    sport: result.sport,
    matchId: result.matchId,
    competition: result.competition,
    kickoff: new Date(result.kickoff).toISOString(),
    homeTeam: result.homeTeam,
    awayTeam: result.awayTeam,
    homeScore: result.homeScore,
    awayScore: result.awayScore,
    finalHomeScore: result.finalHomeScore,
    finalAwayScore: result.finalAwayScore,
    decidedIn: result.decidedIn,
    provider: result.provider,
    sourceUrl: result.sourceUrl,
    retrievedAt: new Date(result.retrievedAt).toISOString(),
    contentHash: result.contentHash.toLowerCase(),
  });
}

export function sportResultFingerprint(result: SportResult): `0x${string}` {
  return keccak256(toBytes(sportResultPayload(result)));
}

/** UTC dates (YYYY-MM-DD) to look at in a run: yesterday and today, so late games are caught after midnight. */
export function resultDates(now: number): [string, string] {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return [day(now - 24 * 3_600_000), day(now)];
}

export function parseResultDate(value: unknown, now: number): string | null {
  if (value === undefined) return new Date(now).toISOString().slice(0, 10);
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(Date.parse(`${text}T00:00:00Z`))) return null;
  return text;
}
