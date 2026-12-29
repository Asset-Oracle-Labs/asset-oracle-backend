import { z } from "zod";
import { NETWORK, type NetworkName } from "../config/network.js";
import { repositoryConfigJson } from "./networkConfig.js";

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

export const releaseEntrySchema = z.object({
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

/**
 * Events, the official sites their dates must come from, and who may submit them on the site. Regional creators submit
 * the Regional events; the owner can submit any. A submitted date waits for the owner's approval.
 */
export const RELEASE_EVENTS: Readonly<Record<string, { hosts: readonly string[]; regional: boolean; observationIsReleaseDay: boolean }>> = {
  "FOMC rate decision": { hosts: ["federalreserve.gov"], regional: false, observationIsReleaseDay: false },
  "US GDP advance estimate": { hosts: ["bea.gov"], regional: false, observationIsReleaseDay: false },
  "CBN MPC decision": { hosts: ["cbn.gov.ng"], regional: true, observationIsReleaseDay: true },
  "NBS CPI release": { hosts: ["nigerianstat.gov.ng"], regional: true, observationIsReleaseDay: true },
  "GSS CPI release": { hosts: ["statsghana.gov.gh"], regional: true, observationIsReleaseDay: true },
  "KNBS CPI release": { hosts: ["knbs.or.ke"], regional: true, observationIsReleaseDay: true },
  "Stats SA CPI release": { hosts: ["statssa.gov.za"], regional: true, observationIsReleaseDay: true },
  "SARB MPC decision": { hosts: ["resbank.co.za"], regional: true, observationIsReleaseDay: true },
  "CBK MPC decision": { hosts: ["centralbank.go.ke"], regional: true, observationIsReleaseDay: true },
  "BoG MPC decision": { hosts: ["bog.gov.gh"], regional: true, observationIsReleaseDay: true },
  // Official African figures on a fixed rhythm (usually set as a repeating schedule).
  "CBN external reserves (weekly)": { hosts: ["cbn.gov.ng"], regional: true, observationIsReleaseDay: true },
  "NGX All-Share Index weekly close": { hosts: ["ngxgroup.com"], regional: true, observationIsReleaseDay: true },
  "EPRA fuel price review (Kenya)": { hosts: ["epra.go.ke"], regional: true, observationIsReleaseDay: true },
  "South Africa fuel price adjustment": { hosts: ["energy.gov.za", "dmre.gov.za"], regional: true, observationIsReleaseDay: true },
  "NBS GDP release": { hosts: ["nigerianstat.gov.ng"], regional: true, observationIsReleaseDay: true },
  // US figures read from FRED (owner, 28 Dec 2026): BLS blocks the bot, so the dates are entered here from each
  // publisher's own schedule and the figures come from FRED. observationDate is the month or week FRED files it under.
  "US CPI release": { hosts: ["bls.gov"], regional: false, observationIsReleaseDay: false },
  "US PPI release": { hosts: ["bls.gov"], regional: false, observationIsReleaseDay: false },
  "US jobs report": { hosts: ["bls.gov"], regional: false, observationIsReleaseDay: false },
  "US job openings (JOLTS)": { hosts: ["bls.gov"], regional: false, observationIsReleaseDay: false },
  "US retail sales release": { hosts: ["census.gov"], regional: false, observationIsReleaseDay: false },
  "US industrial production release": { hosts: ["federalreserve.gov"], regional: false, observationIsReleaseDay: false },
  // RWA > Real estate (owner, 29 Dec 2026): US housing figures read from FRED, dated from the publishers' own schedules.
  "US housing starts release": { hosts: ["census.gov"], regional: false, observationIsReleaseDay: false },
  "US new home sales release": { hosts: ["census.gov"], regional: false, observationIsReleaseDay: false },
  "US home prices (Case-Shiller)": { hosts: ["spglobal.com"], regional: false, observationIsReleaseDay: false },
  "US jobless claims (weekly)": { hosts: ["stlouisfed.org", "dol.gov"], regional: false, observationIsReleaseDay: false },
  "US continuing claims (weekly)": { hosts: ["stlouisfed.org", "dol.gov"], regional: false, observationIsReleaseDay: false },
  "US weekly economic index": { hosts: ["stlouisfed.org", "dallasfed.org"], regional: false, observationIsReleaseDay: false },
  "US mortgage rate (weekly)": { hosts: ["stlouisfed.org", "freddiemac.com"], regional: false, observationIsReleaseDay: false },
  // Validator-decided central bank and statistics releases (owner, 28 Dec 2026).
  "ECB rate decision": { hosts: ["ecb.europa.eu"], regional: false, observationIsReleaseDay: true },
  "BoE rate decision": { hosts: ["bankofengland.co.uk"], regional: false, observationIsReleaseDay: true },
  "US financial stress index (weekly)": { hosts: ["stlouisfed.org"], regional: false, observationIsReleaseDay: false },
  "Euro area inflation flash": { hosts: ["ec.europa.eu", "ecb.europa.eu"], regional: false, observationIsReleaseDay: true },
  "UK CPI release": { hosts: ["ons.gov.uk"], regional: false, observationIsReleaseDay: true },
  "UK labour market release": { hosts: ["ons.gov.uk"], regional: false, observationIsReleaseDay: true },
  "UK GDP first estimate": { hosts: ["ons.gov.uk"], regional: false, observationIsReleaseDay: true },
  "Kenya T-bill auction": { hosts: ["centralbank.go.ke"], regional: true, observationIsReleaseDay: true },
  "Nigeria T-bill auction": { hosts: ["cbn.gov.ng"], regional: true, observationIsReleaseDay: true },
  "Stats SA labour force survey": { hosts: ["statssa.gov.za"], regional: true, observationIsReleaseDay: true },
  "Stats SA GDP release": { hosts: ["statssa.gov.za"], regional: true, observationIsReleaseDay: true },
  // IMF World Economic Outlook (April and October). observationDate is 1 January of the year the markets ask about.
  "IMF World Economic Outlook": { hosts: ["imf.org"], regional: false, observationIsReleaseDay: false },
  // Culture > Awards (owner, 28 Dec 2026): validator-decided winner markets on African award categories.
  "Grammy Awards": { hosts: ["grammy.com"], regional: true, observationIsReleaseDay: true },
};

/** True when the source link is on the event's official site (the site itself or a subdomain). */
export function isOfficialSource(event: string, source: string): boolean {
  const rule = RELEASE_EVENTS[event];
  if (!rule) return false;
  let host: string;
  try { host = new URL(source).hostname.toLowerCase(); } catch { return false; }
  return rule.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/** Merge entries from several places (the file and approved submissions); the first copy of an event and time wins. */
export function mergeReleaseCalendars(...lists: OfficialRelease[][]): OfficialRelease[] {
  const seen = new Set<string>();
  const merged: OfficialRelease[] = [];
  for (const entry of lists.flat()) {
    const key = `${entry.event}|${entry.at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged.sort((a, b) => a.at - b.at);
}

/**
 * The calendar from the repository (on mainnet with config/release-calendar.mainnet-extra.json added); an empty list
 * when the file is missing. Throws on an invalid file.
 */
export function loadReleaseCalendar(cwd = process.cwd(), network: NetworkName = NETWORK.name): OfficialRelease[] {
  const json = repositoryConfigJson(RELEASE_CALENDAR_FILE, network, cwd);
  return json === null ? [] : parseReleaseCalendar(json);
}

/**
 * The next release of an event that a market can still open for: announced more than an hour from now (so the market
 * is not closing as it opens) and no further ahead than the look-ahead.
 */
export function nextRelease(calendar: readonly OfficialRelease[], event: string, now: number, lookaheadMs: number): OfficialRelease | null {
  return calendar.find((entry) => entry.event === event && entry.at - 60 * 60_000 > now && entry.at - now <= lookaheadMs) ?? null;
}
