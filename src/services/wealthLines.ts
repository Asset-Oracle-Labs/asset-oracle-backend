import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { ensureSchema } from "./schemaSetup.js";

/**
 * RWA > Wealth (owner, 22 Dec 2026): weekly "Will X be worth more than $N billion?" markets. No free feed gives net
 * worth, so the Support admin sets each person's line for the coming week on the Support Admin page, the markets open
 * on Monday morning (Lagos) and validators settle them on Friday night after the US close from Forbes Real-Time
 * Billionaires, whose link is in their vote message. A person with no line for the week gets no market that week.
 */
export const FORBES_REAL_TIME_URL = "https://www.forbes.com/real-time-billionaires/";

/** The Support admin's boxes come in these groups, in this order (owner, 26 Dec 2026: 25 people). */
export const WEALTH_GROUPS = ["International", "Africa", "Crypto"] as const;
export type WealthGroup = typeof WEALTH_GROUPS[number];

/**
 * Each person's Forbes profile (its "Real Time Net Worth" is what validators read). Every address was checked to exist
 * on 26 Dec 2026; Forbes spells Rabiu's as one word.
 */
export const WEALTH_PEOPLE = [
  { key: "elon-musk", name: "Elon Musk", group: "International", forbesUrl: "https://www.forbes.com/profile/elon-musk/" },
  { key: "jeff-bezos", name: "Jeff Bezos", group: "International", forbesUrl: "https://www.forbes.com/profile/jeff-bezos/" },
  { key: "mark-zuckerberg", name: "Mark Zuckerberg", group: "International", forbesUrl: "https://www.forbes.com/profile/mark-zuckerberg/" },
  { key: "larry-page", name: "Larry Page", group: "International", forbesUrl: "https://www.forbes.com/profile/larry-page/" },
  { key: "warren-buffett", name: "Warren Buffett", group: "International", forbesUrl: "https://www.forbes.com/profile/warren-buffett/" },
  { key: "michael-dell", name: "Michael Dell", group: "International", forbesUrl: "https://www.forbes.com/profile/michael-dell/" },
  { key: "aliko-dangote", name: "Aliko Dangote", group: "Africa", forbesUrl: "https://www.forbes.com/profile/aliko-dangote/" },
  { key: "abdul-samad-rabiu", name: "Abdul Samad Rabiu", group: "Africa", forbesUrl: "https://www.forbes.com/profile/abdulsamad-rabiu/" },
  { key: "mike-adenuga", name: "Mike Adenuga", group: "Africa", forbesUrl: "https://www.forbes.com/profile/mike-adenuga/" },
  { key: "femi-otedola", name: "Femi Otedola", group: "Africa", forbesUrl: "https://www.forbes.com/profile/femi-otedola/" },
  { key: "johann-rupert", name: "Johann Rupert", group: "Africa", forbesUrl: "https://www.forbes.com/profile/johann-rupert/" },
  { key: "nicky-oppenheimer", name: "Nicky Oppenheimer", group: "Africa", forbesUrl: "https://www.forbes.com/profile/nicky-oppenheimer/" },
  { key: "nassef-sawiris", name: "Nassef Sawiris", group: "Africa", forbesUrl: "https://www.forbes.com/profile/nassef-sawiris/" },
  { key: "mohamed-mansour", name: "Mohamed Mansour", group: "Africa", forbesUrl: "https://www.forbes.com/profile/mohamed-mansour/" },
  { key: "michiel-le-roux", name: "Michiel Le Roux", group: "Africa", forbesUrl: "https://www.forbes.com/profile/michiel-le-roux/" },
  { key: "othman-benjelloun", name: "Othman Benjelloun", group: "Africa", forbesUrl: "https://www.forbes.com/profile/othman-benjelloun/" },
  { key: "strive-masiyiwa", name: "Strive Masiyiwa", group: "Africa", forbesUrl: "https://www.forbes.com/profile/strive-masiyiwa/" },
  { key: "mohammed-dewji", name: "Mohammed Dewji", group: "Africa", forbesUrl: "https://www.forbes.com/profile/mohammed-dewji/" },
  { key: "jannie-mouton", name: "Jannie Mouton", group: "Africa", forbesUrl: "https://www.forbes.com/profile/jannie-mouton/" },
  { key: "changpeng-zhao", name: "Changpeng Zhao", group: "Crypto", forbesUrl: "https://www.forbes.com/profile/changpeng-zhao/" },
  { key: "paolo-ardoino", name: "Paolo Ardoino", group: "Crypto", forbesUrl: "https://www.forbes.com/profile/paolo-ardoino/" },
  { key: "chris-larsen", name: "Chris Larsen", group: "Crypto", forbesUrl: "https://www.forbes.com/profile/chris-larsen/" },
  { key: "justin-sun", name: "Justin Sun", group: "Crypto", forbesUrl: "https://www.forbes.com/profile/justin-sun/" },
  { key: "brian-armstrong", name: "Brian Armstrong", group: "Crypto", forbesUrl: "https://www.forbes.com/profile/brian-armstrong/" },
  { key: "pavel-durov", name: "Pavel Durov", group: "Crypto", forbesUrl: "https://www.forbes.com/profile/pavel-durov/" },
] as const satisfies ReadonlyArray<{ key: string; name: string; group: WealthGroup; forbesUrl: string }>;
export type WealthPersonKey = typeof WEALTH_PEOPLE[number]["key"];

export function isWealthPerson(key: string): key is WealthPersonKey {
  return WEALTH_PEOPLE.some((person) => person.key === key);
}

const LAGOS_OFFSET_MS = 3_600_000;

/** Pure: the Lagos date (YYYY-MM-DD) of the Monday of the week that contains `now`. */
export function lagosWeekMonday(now: number): string {
  const lagos = new Date(now + LAGOS_OFFSET_MS);
  const back = (lagos.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate() - back)).toISOString().slice(0, 10);
}

/**
 * Pure: the week the Support admin is setting lines for: this week on a Monday (the markets open during Monday's
 * generator runs), otherwise next Monday's week.
 */
export function wealthTargetWeek(now: number): string {
  const monday = lagosWeekMonday(now);
  const isMonday = new Date(now + LAGOS_OFFSET_MS).getUTCDay() === 1;
  if (isMonday) return monday;
  return new Date(Date.parse(`${monday}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
}

/** Pure: a line in billions of US dollars: positive, at most two decimals, below 10,000. */
export function validLine(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0 || number >= 10_000) return null;
  return Math.round(number * 100) / 100 === number ? number : null;
}

/** Pure: "$28.6 billion" style text for a line. */
export function lineText(billions: number): string {
  return `$${billions.toLocaleString("en-US", { maximumFractionDigits: 2 })} billion`;
}

async function createTables(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS support_wealth_lines (
      network TEXT NOT NULL,
      week_start DATE NOT NULL,
      person_key TEXT NOT NULL,
      line_billions NUMERIC(12, 2) NOT NULL CHECK (line_billions > 0),
      set_by TEXT NOT NULL,
      set_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (network, week_start, person_key)
    )`);
}

const ensureTables = () => ensureSchema("support-wealth-lines", createTables);

export type WealthLine = { personKey: WealthPersonKey; name: string; group: WealthGroup; forbesUrl: string; lineBillions: number | null; setBy: string | null; setAt: string | null };

/** Every person with the line set for a week (null where none is set yet). */
export async function wealthLinesForWeek(weekStart: string): Promise<WealthLine[]> {
  await ensureTables();
  const result = await database.query<{ person_key: string; line_billions: string; set_by: string; set_at: Date }>(
    "SELECT person_key, line_billions::text, set_by, set_at FROM support_wealth_lines WHERE network = $1 AND week_start = $2",
    [NETWORK.name, weekStart],
  );
  const byKey = new Map(result.rows.map((row) => [row.person_key, row]));
  return WEALTH_PEOPLE.map((person) => {
    const row = byKey.get(person.key);
    return {
      personKey: person.key,
      name: person.name,
      group: person.group,
      forbesUrl: person.forbesUrl,
      lineBillions: row ? Number(row.line_billions) : null,
      setBy: row?.set_by ?? null,
      setAt: row ? new Date(row.set_at).toISOString() : null,
    };
  });
}

/** Sets (or clears, with null) one person's line for a week. */
export async function saveWealthLine(weekStart: string, personKey: WealthPersonKey, lineBillions: number | null, setBy: string): Promise<void> {
  await ensureTables();
  if (lineBillions === null) {
    await database.query("DELETE FROM support_wealth_lines WHERE network = $1 AND week_start = $2 AND person_key = $3", [NETWORK.name, weekStart, personKey]);
    return;
  }
  await database.query(
    `INSERT INTO support_wealth_lines (network, week_start, person_key, line_billions, set_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (network, week_start, person_key) DO UPDATE SET line_billions = EXCLUDED.line_billions, set_by = EXCLUDED.set_by, set_at = NOW()`,
    [NETWORK.name, weekStart, personKey, lineBillions, setBy],
  );
}

/** The line set for this week's markets (the generator's read), or null. */
export async function currentWealthLine(personKey: string, now: number): Promise<number | null> {
  if (!isWealthPerson(personKey)) return null;
  const lines = await wealthLinesForWeek(lagosWeekMonday(now));
  return lines.find((line) => line.personKey === personKey)?.lineBillions ?? null;
}
