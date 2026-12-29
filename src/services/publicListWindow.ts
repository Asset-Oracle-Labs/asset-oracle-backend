/**
 * The public market list leaves out finished markets once they are a week old (owner, 29 Dec 2026).
 *
 * Testnet lists about 2,800 published markets and gains about 200 a day, and the site loaded every one on each visit.
 * Settled, refunded and cancelled markets whose close time is more than 7 days ago now stay out of
 * GET /api/markets/public. Nothing is deleted: their records, statistics, verification pages and the wallet's own
 * positions and claims are unchanged, and `?include=finished` still returns the whole list (for the admin page and
 * links to an old market).
 */

export const FINISHED_LISTING_DAYS = 7;

const DAY_MS = 24 * 60 * 60_000;
const FINAL_STATES = new Set(["SETTLED", "REFUNDABLE", "CANCELLED"]);

/** True when the request asks for the whole list, finished markets of every age included. */
export function includesFinished(value: unknown): boolean {
  return typeof value === "string" && ["finished", "all"].includes(value.trim().toLowerCase());
}

/** Whether a market stays in the default public list at `now`. Unknown states and unreadable dates always stay. */
export function shownInPublicList(
  market: { closesAt?: string | Date | null; onchainLifecycleStatus?: string | null },
  now: number,
  days = FINISHED_LISTING_DAYS,
): boolean {
  if (!FINAL_STATES.has((market.onchainLifecycleStatus ?? "").toUpperCase())) return true;
  const closes = market.closesAt ? new Date(market.closesAt).getTime() : Number.NaN;
  if (!Number.isFinite(closes)) return true;
  return now - closes <= days * DAY_MS;
}
