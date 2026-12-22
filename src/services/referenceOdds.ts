import { database } from "../config/database.js";

/**
 * Reference odds (owner, 22 Dec 2026): the owner can link a market to the same question on Polymarket, and its page
 * shows "For reference: Polymarket N%" under Asset Oracle's own odds. The link is set by hand, never matched
 * automatically, and the outside number is never mixed into Asset Oracle's own odds or results.
 */

const GAMMA = "https://gamma-api.polymarket.com";
const CACHE_MS = 5 * 60_000;

/** Pure: the market slug from a polymarket.com link (/event/<event>/<market> or /event/<event>), or null. */
export function parsePolymarketUrl(value: string): { eventSlug: string; marketSlug: string | null } | null {
  let url: URL;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== "https:" || !/^(www\.)?polymarket\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "event" || !parts[1]) return null;
  const slug = /^[a-z0-9][a-z0-9-]{0,199}$/;
  if (!slug.test(parts[1]) || (parts[2] && !slug.test(parts[2]))) return null;
  return { eventSlug: parts[1], marketSlug: parts[2] ?? null };
}

type GammaMarket = { slug?: string; question?: string; outcomes?: string; outcomePrices?: string; closed?: boolean };

/** Pure: the YES price (0 to 1) of a Gamma market with Yes and No outcomes, or null. */
export function yesPriceOf(market: GammaMarket): number | null {
  try {
    const outcomes = JSON.parse(market.outcomes ?? "[]") as unknown[];
    const prices = JSON.parse(market.outcomePrices ?? "[]") as unknown[];
    const index = outcomes.findIndex((outcome) => String(outcome).toLowerCase() === "yes");
    if (index < 0 || outcomes.length !== 2) return null;
    const price = Number(prices[index]);
    return Number.isFinite(price) && price >= 0 && price <= 1 ? price : null;
  } catch {
    return null;
  }
}

async function gamma<T>(path: string): Promise<T> {
  const response = await fetch(`${GAMMA}${path}`, { signal: AbortSignal.timeout(8_000), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`Polymarket answered ${response.status}.`);
  return await response.json() as T;
}

/** The one Yes/No market a link points to: the market slug, or an event that has exactly one market. */
async function resolveMarket(link: { eventSlug: string; marketSlug: string | null }): Promise<GammaMarket | null> {
  if (link.marketSlug) {
    const markets = await gamma<GammaMarket[]>(`/markets?slug=${encodeURIComponent(link.marketSlug)}`);
    return markets[0] ?? null;
  }
  const events = await gamma<Array<{ markets?: GammaMarket[] }>>(`/events?slug=${encodeURIComponent(link.eventSlug)}`);
  const markets = events[0]?.markets ?? [];
  return markets.length === 1 ? markets[0]! : null;
}

let tableReady = false;
async function ensureTable(): Promise<void> {
  if (tableReady) return;
  await database.query(`
    CREATE TABLE IF NOT EXISTS market_reference_odds (
      proposal_id UUID PRIMARY KEY, source TEXT NOT NULL, url TEXT NOT NULL, event_slug TEXT NOT NULL, market_slug TEXT,
      set_by TEXT NOT NULL, set_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  tableReady = true;
}

export type ReferenceOdds = { source: "Polymarket"; url: string; question: string | null; probabilityYes: number; fetchedAt: string };

const cache = new Map<string, { at: number; value: ReferenceOdds | null }>();

/** Owner: link a market to a Polymarket market (checked live first), or unlink it with null. */
export async function setReferenceLink(proposalId: string, url: string | null, by: string): Promise<{ ok: true; odds: ReferenceOdds | null } | { ok: false; error: string }> {
  await ensureTable();
  cache.delete(proposalId);
  if (url === null) {
    await database.query("DELETE FROM market_reference_odds WHERE proposal_id = $1", [proposalId]);
    return { ok: true, odds: null };
  }
  const link = parsePolymarketUrl(url);
  if (!link) return { ok: false, error: "Paste a polymarket.com/event/… link." };
  const market = await resolveMarket(link).catch(() => null);
  const price = market ? yesPriceOf(market) : null;
  if (!market || price === null) return { ok: false, error: "That link isn't one Yes/No market on Polymarket. Open the market itself and copy its link." };
  await database.query(
    `INSERT INTO market_reference_odds (proposal_id, source, url, event_slug, market_slug, set_by) VALUES ($1, 'polymarket', $2, $3, $4, $5)
     ON CONFLICT (proposal_id) DO UPDATE SET url = EXCLUDED.url, event_slug = EXCLUDED.event_slug, market_slug = EXCLUDED.market_slug, set_by = EXCLUDED.set_by, set_at = NOW()`,
    [proposalId, url.trim(), link.eventSlug, link.marketSlug, by.toLowerCase()],
  );
  return { ok: true, odds: await getReferenceOdds(proposalId) };
}

/** A market's reference odds, or null when none is linked or Polymarket can't be read. Cached 5 minutes. */
export async function getReferenceOdds(proposalId: string, now = Date.now()): Promise<ReferenceOdds | null> {
  const hit = cache.get(proposalId);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  await ensureTable();
  const row = await database.query<{ url: string; event_slug: string; market_slug: string | null }>(
    "SELECT url, event_slug, market_slug FROM market_reference_odds WHERE proposal_id = $1", [proposalId]);
  const link = row.rows[0];
  let value: ReferenceOdds | null = null;
  if (link) {
    const market = await resolveMarket({ eventSlug: link.event_slug, marketSlug: link.market_slug }).catch(() => null);
    const price = market ? yesPriceOf(market) : null;
    if (price !== null) value = { source: "Polymarket", url: link.url, question: market?.question ?? null, probabilityYes: price, fetchedAt: new Date(now).toISOString() };
  }
  cache.set(proposalId, { at: now, value });
  return value;
}
