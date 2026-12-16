import { utcDayKey, type FootballTeam } from "./footballDataMatches.js";

/**
 * Sports added on 16 Dec 2026 (owner): cricket, UFC / MMA, rugby and Formula 1. Each source turns its schedule into
 * these fixtures, so the generator treats them like football, NBA, NFL and tennis matches: one market per template
 * per fixture, a quota per UTC start day, and the same close / read / resolve timing around the start.
 */
export type ExtraFixture = {
  /** A positive whole number the generator uses to avoid making the same market twice. */
  id: number;
  kickoff: string;
  competitionName: string;
  /** Team, fighter or driver the question is about (YES side). */
  home: FootballTeam;
  /** Opponent (NO side); for Formula 1 single-driver markets, "the field". */
  away: FootballTeam;
  /** How much interest the fixture draws (main events, big leagues, top drivers rank higher). */
  priority: number;
  /** Extra query fields the market keeps to read its result (provider IDs, season and round, format). */
  query: Record<string, string | number>;
  /** Cricket only: the match format ("t20"); sets the runs and wickets lines. */
  format?: string;
};

export type ExtraSelection = {
  now: number;
  minLeadMinutes: number;
  lookaheadHours: number;
  perDay: number;
  existingPerDay: ReadonlyMap<string, number>;
  excludeIds: ReadonlySet<number>;
};

/** Pure: fixtures starting in the window, most interesting first, at most `perDay` per UTC start day. */
export function selectExtraFixtures(fixtures: readonly ExtraFixture[], options: ExtraSelection): ExtraFixture[] {
  const earliest = options.now + options.minLeadMinutes * 60_000;
  const latest = options.now + options.lookaheadHours * 3_600_000;
  const eligible = fixtures.filter((fixture) => {
    const start = Date.parse(fixture.kickoff);
    return Number.isFinite(start) && start >= earliest && start <= latest && !options.excludeIds.has(fixture.id);
  });
  const ranked = [...eligible].sort((a, b) => b.priority - a.priority || Date.parse(a.kickoff) - Date.parse(b.kickoff) || a.id - b.id);
  const used = new Map(options.existingPerDay);
  const selected: ExtraFixture[] = [];
  for (const fixture of ranked) {
    const day = utcDayKey(Date.parse(fixture.kickoff));
    const count = used.get(day) ?? 0;
    if (count >= options.perDay) continue;
    used.set(day, count + 1);
    selected.push(fixture);
  }
  return selected;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** A stable positive ID (under 2^48) from a text key, for providers whose IDs are not numbers. */
export function numericIdFrom(key: string): number {
  let hash = 0n;
  for (const char of key) hash = (hash * 131n + BigInt(char.codePointAt(0)!)) % 281_474_976_710_597n;
  return Number(hash) + 1;
}

export function plainTeam(name: string, crest: string | null = null): FootballTeam {
  const clean = name.trim().slice(0, 80);
  return { name: clean, fullName: clean, crest };
}
