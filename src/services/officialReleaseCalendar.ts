import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

/**
 * Official release calendar (config/release-calendar.json): the dates of scheduled official announcements that
 * markets are made for, entered by hand from each publisher's own published calendar. Examples: US Federal Reserve
 * rate decisions (FOMC), US GDP releases (BEA), and later central-bank and statistics-office releases.
 *
 * Each entry says when the figure is announced (`at`, UTC), what it is about (`period`, used as {{period}} in the
 * question), which date the published figure is filed under at the data source (`observationDate`), and the page the
 * date was taken from (`source`). A market for an entry opens before the announcement, closes just before it, and
 * settles on the figure for `observationDate`.
 *
 * Wrong dates cost money, so every entry must name an https source page, and the file is checked when it loads: a bad
 * entry stops the whole file from loading (no official-release markets are made) rather than being skipped quietly.
 */
export const RELEASE_CALENDAR_FILE = "config/release-calendar.json";

const releaseEntrySchema = z.object({
  event: z.string().trim().min(3).max(80),
  at: z.string().datetime({ offset: false, message: "at must be a UTC time such as 2027-01-27T19:00:00Z" }),
  period: z.string().trim().min(3).max(60),
  observationDate: z.string().date(),
  source: z.string().url().refine((value) => value.startsWith("https://"), "source must be an https link to the official calendar"),
  note: z.string().trim().max(300).optional(),
}).strict();

export type OfficialRelease = Omit<z.infer<typeof releaseEntrySchema>, "at"> & { at: number };

export function parseReleaseCalendar(raw: string): OfficialRelease[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`${RELEASE_CALENDAR_FILE} is not valid JSON.`); }
  const result = z.array(releaseEntrySchema).max(500).safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid release calendar entry at ${issue.path.join(".") || "root"}: ${issue.message}`);
  }
  const seen = new Set<string>();
  return result.data.map((entry) => {
    const key = `${entry.event}|${entry.at}`;
    if (seen.has(key)) throw new Error(`Duplicate release calendar entry: ${entry.event} at ${entry.at}.`);
    seen.add(key);
    return { ...entry, at: Date.parse(entry.at) };
  }).sort((a, b) => a.at - b.at);
}

/** The calendar from the repository; an empty list when the file is missing. Throws on an invalid file. */
export function loadReleaseCalendar(cwd = process.cwd()): OfficialRelease[] {
  const file = resolve(cwd, RELEASE_CALENDAR_FILE);
  if (!existsSync(file)) return [];
  return parseReleaseCalendar(readFileSync(file, "utf8"));
}

/**
 * The next release of an event that a market can still open for: announced more than an hour from now (so the market
 * is not closing as it opens) and no further ahead than the look-ahead.
 */
export function nextRelease(calendar: readonly OfficialRelease[], event: string, now: number, lookaheadMs: number): OfficialRelease | null {
  return calendar.find((entry) => entry.event === event && entry.at - 60 * 60_000 > now && entry.at - now <= lookaheadMs) ?? null;
}
