/**
 * Market sources that no data provider reads: validators decide the result from the official source named in the
 * market. The bot never collects evidence or prepares a recommendation for them.
 *  - "human-validation": a person's own proposal (paid users, market creators, Regional creators).
 *  - "official-release": a generated market on an official announcement from the release calendar (central-bank
 *    decisions, statistics-office releases), settled from the publisher's own release.
 */
export const VALIDATOR_DECIDED_SOURCES = ["human-validation", "official-release"] as const;

export function isValidatorDecidedSource(sourceId: unknown): boolean {
  return (VALIDATOR_DECIDED_SOURCES as readonly string[]).includes(String(sourceId ?? "").trim().toLowerCase());
}

/** SQL list for queries: ('human-validation', 'official-release'). */
export const VALIDATOR_DECIDED_SQL_LIST = `(${VALIDATOR_DECIDED_SOURCES.map((source) => `'${source}'`).join(", ")})`;
