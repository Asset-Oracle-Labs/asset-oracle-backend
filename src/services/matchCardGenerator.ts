import { buildCard, settleCard, footballDataFacts, highlightlySoccerFacts, highlightlyTeamFacts, apiSportsNflFacts, apiSportsRugbyFacts, type CardEvent, type QuestionOutcome } from "./matchCardMarkets.js";
import { HIGHLIGHTLY_NBA_SOURCE, nbaGame, nbaGamesOn, ncaabGame, nhlGame, parseNbaGames, soccerMatch } from "./highlightly.js";
import { footballDataMatch } from "./footballDataProvider.js";
import { nflGame } from "./nflProvider.js";
import { rugbyGame } from "./rugbyGames.js";
import type { NewMatchCard } from "./matchCardStore.js";

/**
 * Which games get a match card, and how each card's result is read (owner, 26 Dec 2026).
 *
 * Games come from what the market generator already found (no extra provider call), except the NBA, which is listed
 * from Highlightly (league NBA, today and tomorrow, two reads per generator run) because API-Sports' free plan only
 * covers yesterday to tomorrow. Tennis, cricket, UFC and Formula 1 cards are built by the catalogue but not listed yet.
 *
 * Each card reads its game's result ONCE when the game should be over (and again every 30 minutes until the provider
 * shows it finished, at most 24 times). That one answer gives every question's suggested result for validators.
 */

/** Market generator sources that have a card sport, and how long after the market closes the game should be over. */
export const CARD_SOURCES: Record<string, { sport: CardEvent["sport"]; label: string }> = {
  "football-data": { sport: "football", label: "football-data.org" },
  "highlightly-soccer": { sport: "highlightly-soccer", label: "Highlightly" },
  "api-american-football": { sport: "nfl", label: "API-Sports American Football" },
  "highlightly-nhl": { sport: "nhl", label: "Highlightly NHL" },
  "highlightly-ncaab": { sport: "ncaab", label: "Highlightly college basketball" },
  "api-rugby": { sport: "rugby", label: "API-Sports Rugby" },
  [HIGHLIGHTLY_NBA_SOURCE]: { sport: "nba", label: "Highlightly NBA" },
};

const HOURS = 3_600_000;
/** How long after kickoff each sport's result should be published. */
const RESULT_AFTER_KICKOFF: Record<string, number> = { football: 2.25 * HOURS, "highlightly-soccer": 2.25 * HOURS, nfl: 4 * HOURS, nhl: 3 * HOURS, ncaab: 2.5 * HOURS, rugby: 2.25 * HOURS, nba: 3 * HOURS };
/** Knockout-style football competitions, where the Extra time and Penalties markets are added. */
const KNOCKOUT = /\bcup\b|copa|coupe|pokal|coppa|ta(c|ç)a|knockout|play-?off/i;

const text = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 80) : "");

/**
 * Single-market sources that match cards replace (owner, 26 Dec 2026: "the previous ones need to leave"). While match
 * cards are on, their generated single markets are dismissed before automatic approval, so only the card shows; the
 * generator still finds the games, which is where cards come from.
 */
export const REPLACED_SINGLE_SOURCES = ["football-data", "highlightly-soccer", "api-nba", "api-american-football", "highlightly-nhl", "highlightly-ncaab", "api-rugby"] as const;

/** Pure: a card for one game the market generator found, or null when its record lacks what a card needs. */
export function cardFromCandidate(source: string, matchId: string, proposal: Record<string, unknown>): NewMatchCard | null {
  const config = CARD_SOURCES[source];
  if (!config || !/^\d{1,12}$/.test(matchId)) return null;
  const rule = proposal.resolutionRule as Record<string, unknown> | undefined;
  const query = (rule?.query ?? {}) as Record<string, unknown>;
  const home = text(query.homeTeam), away = text(query.awayTeam);
  const closes = Date.parse(String(proposal.closesAt ?? ""));
  if (!home || !away || home === away || !Number.isFinite(closes)) return null;
  const competition = text(query.competition);
  const kickoff = closes + 10 * 60_000;
  const crest = (value: unknown) => (typeof value === "string" && /^https:\/\/[^\s]{8,300}$/.test(value) ? value : null);
  const look = { homeCrest: crest(query.homeCrest), awayCrest: crest(query.awayCrest), competition: competition || null };
  const event: CardEvent = config.sport === "football"
    ? { sport: "football", home, away, knockout: KNOCKOUT.test(competition), source: `${config.label} match ${matchId}`, ...look }
    : config.sport === "highlightly-soccer"
      ? { sport: "highlightly-soccer", home, away, source: `${config.label} match ${matchId}`, ...look }
      : { sport: config.sport as "nfl" | "nhl" | "ncaab" | "rugby" | "nba", home, away, source: `${config.label} game ${matchId}`, ...look };
  return {
    sport: config.sport, provider: source, providerMatchId: matchId,
    title: competition ? `${home} v ${away} (${competition})` : `${home} v ${away}`,
    event, layout: buildCard(event),
    lockTime: new Date(closes),
    resolveAfter: new Date(kickoff + (RESULT_AFTER_KICKOFF[config.sport] ?? 3 * HOURS)),
  };
}

/** NBA games from Highlightly for today and tomorrow (UTC). Two reads. */
export async function nbaCards(now: number): Promise<NewMatchCard[]> {
  const cards: NewMatchCard[] = [];
  for (const offset of [0, 1]) {
    const date = new Date(now + offset * 24 * HOURS).toISOString().slice(0, 10);
    try {
      for (const game of parseNbaGames((await nbaGamesOn(date)).data)) {
        const kickoff = Date.parse(game.kickoff);
        const event: CardEvent = { sport: "nba", home: game.home.name, away: game.away.name, source: `Highlightly NBA game ${game.id}`,
          homeCrest: game.home.crest ?? null, awayCrest: game.away.crest ?? null, competition: "NBA" };
        cards.push({
          sport: "nba", provider: HIGHLIGHTLY_NBA_SOURCE, providerMatchId: String(game.id), title: `${game.home.name} v ${game.away.name} (NBA)`,
          event, layout: buildCard(event), lockTime: new Date(kickoff - 5 * 60_000), resolveAfter: new Date(kickoff + RESULT_AFTER_KICKOFF.nba!),
        });
      }
    } catch (error) {
      console.warn(`Match cards: could not list NBA games for ${date}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return cards;
}

/**
 * Pure: which new cards to open. At most `limit`, spread across sports (one per sport in turn, soonest first), each
 * locking at least `minLeadMs` from now so players have time to pick.
 */
/** The key for one provider game, as carded games are listed by the store. */
export const cardGameKey = (provider: string, matchId: string) => `${provider}:${matchId}`;

export function pickCards(cards: readonly NewMatchCard[], now: number, limit: number, minLeadMs: number, carded: ReadonlySet<string> = new Set()): NewMatchCard[] {
  // A game that already has a card is skipped here, not at insert: otherwise it takes a place in the limit and a
  // later game (Crystal Palace v Arsenal on 27 Dec 2026) is left without a card.
  const usable = cards.filter((card) => card.lockTime.getTime() - now >= minLeadMs && !carded.has(cardGameKey(card.provider, card.providerMatchId))).sort((a, b) => a.lockTime.getTime() - b.lockTime.getTime());
  const bySport = new Map<string, NewMatchCard[]>();
  for (const card of usable) bySport.set(card.sport, [...(bySport.get(card.sport) ?? []), card]);
  const picked: NewMatchCard[] = [];
  while (picked.length < limit && [...bySport.values()].some((list) => list.length)) {
    for (const list of bySport.values()) {
      const next = list.shift();
      if (next && picked.length < limit) picked.push(next);
    }
  }
  return picked;
}

/** One provider read of a card's game, turned into facts (null: not finished yet, or unreadable). */
export async function readCardFacts(provider: string, matchId: string): Promise<unknown> {
  const id = Number(matchId);
  switch (provider) {
    case "football-data": return footballDataFacts((await footballDataMatch(id)).data);
    case "highlightly-soccer": return highlightlySoccerFacts((await soccerMatch(id)).data);
    case "highlightly-nhl": return highlightlyTeamFacts((await nhlGame(id)).data, 3);
    case "highlightly-ncaab": return highlightlyTeamFacts((await ncaabGame(id)).data, 2);
    case HIGHLIGHTLY_NBA_SOURCE: return highlightlyTeamFacts((await nbaGame(id)).data, 4);
    case "api-american-football": return apiSportsNflFacts((await nflGame(id)).data);
    case "api-rugby": return apiSportsRugbyFacts((await rugbyGame(id)).data);
    default: return null;
  }
}

/** Pure: every question's suggested result from the facts (null entries are left to the validators). */
export function suggestedOutcomes(event: CardEvent, facts: unknown): Array<QuestionOutcome | null> {
  return settleCard(event, facts);
}
