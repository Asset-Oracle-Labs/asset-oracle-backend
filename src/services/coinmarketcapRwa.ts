import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * Tokenized real-world assets (stocks, ETFs, treasuries) from CoinMarketCap's RWA endpoints.
 * Free Basic plan: about 15,000 credits a month; quotes/latest costs 1 credit per 250 assets, so one request
 * covers every RWA template. The key is read from COINMARKETCAP_API_KEY and sent only as a header.
 *
 * The free plan has no history, so a market is resolved from the latest quote. Every quote carries CoinMarketCap's own
 * `last_updated` time; a quote is only accepted when that time is close to the market's observation time
 * (see checkQuoteFreshness), so a late or stale reading can never settle a market.
 */
const BASE_URL = "https://pro-api.coinmarketcap.com";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 5_000_000;
const SLUG = /^[a-z0-9-]{1,100}$/;

export const CMC_RWA_METRICS = ["tokenized_market_cap", "tokenized_volume_24h", "average_tokenized_price"] as const;

/** A quote may be at most this old when the market's observation time comes. */
export const MAX_QUOTE_AGE_BEFORE_OBSERVATION_MS = 15 * 60_000;
/** And it must be read no later than this after the observation time (the resolution worker runs every 5 minutes). */
export const MAX_READ_DELAY_AFTER_OBSERVATION_MS = 45 * 60_000;

export type CmcRwaQuote = {
  slug: string;
  name: string;
  symbol: string;
  rwa_id: number | null;
  tokenized_market_cap: number | null;
  tokenized_volume_24h: number | null;
  average_tokenized_price: number | null;
  last_updated: string;
};

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** The assets in a quotes/latest or info reply: `data.rwa_assets[]`, or `data` as a list or keyed object. */
function assetRows(body: unknown): Record<string, unknown>[] {
  const data = asRecord(body)?.data;
  if (Array.isArray(data)) return data.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
  const record = asRecord(data);
  if (!record) return [];
  if (Array.isArray(record.rwa_assets)) {
    return record.rwa_assets.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
  }
  return Object.values(record).flatMap((value) => Array.isArray(value) ? value : [value])
    .map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
}

/** Pure: the quotes in a quotes/latest reply, keyed by slug. Rows without a usable time are dropped. */
export function parseCmcRwaQuotes(body: unknown): Map<string, CmcRwaQuote> {
  const quotes = new Map<string, CmcRwaQuote>();
  for (const row of assetRows(body)) {
    const slug = typeof row.slug === "string" ? row.slug.toLowerCase() : "";
    const updated = typeof row.last_updated === "string" ? Date.parse(row.last_updated) : NaN;
    if (!SLUG.test(slug) || !Number.isFinite(updated)) continue;
    quotes.set(slug, {
      slug,
      name: typeof row.name === "string" ? row.name : slug,
      symbol: typeof row.symbol === "string" ? row.symbol : "",
      rwa_id: typeof row.rwa_id === "number" ? row.rwa_id : null,
      tokenized_market_cap: positive(row.tokenized_market_cap),
      tokenized_volume_24h: positive(row.tokenized_volume_24h),
      average_tokenized_price: positive(row.average_tokenized_price),
      last_updated: new Date(updated).toISOString(),
    });
  }
  return quotes;
}

/** Pure: each asset's logo from an info reply (`about.logo`, or `logo`), https only. */
export function parseCmcRwaLogos(body: unknown): Map<string, { name: string; logoUrl: string }> {
  const logos = new Map<string, { name: string; logoUrl: string }>();
  for (const row of assetRows(body)) {
    const slug = typeof row.slug === "string" ? row.slug.toLowerCase() : "";
    const about = asRecord(row.about);
    const logo = typeof about?.logo === "string" ? about.logo : typeof row.logo === "string" ? row.logo : "";
    if (!SLUG.test(slug) || !/^https:\/\/s[0-9]\.coinmarketcap\.com\/[A-Za-z0-9_./%-]+$/.test(logo)) continue;
    logos.set(slug, { name: typeof row.name === "string" ? row.name : slug, logoUrl: logo });
  }
  return logos;
}

/**
 * Pure: is a quote close enough to the observation time to settle a market?
 * Throws with a plain reason when it is not, so the market is retried and, if still late, flagged for review.
 */
export function checkQuoteFreshness(quote: Pick<CmcRwaQuote, "last_updated">, observationMs: number, nowMs: number): void {
  const updated = Date.parse(quote.last_updated);
  if (nowMs - observationMs > MAX_READ_DELAY_AFTER_OBSERVATION_MS) {
    throw new Error("Too late to read a CoinMarketCap quote for this observation time (the free plan has no history); manual review needed.");
  }
  if (!Number.isFinite(updated) || observationMs - updated > MAX_QUOTE_AGE_BEFORE_OBSERVATION_MS) {
    throw new Error("CoinMarketCap's quote is older than 15 minutes at the observation time; waiting for a fresh quote.");
  }
}

export async function cmcGet(path: string, params: Record<string, string>): Promise<{ body: unknown; text: string; sourceUrl: string; retrievedAt: string }> {
  const key = process.env.COINMARKETCAP_API_KEY?.trim();
  if (!key) throw new Error("COINMARKETCAP_API_KEY is required for CoinMarketCap markets.");
  const url = new URL(path, BASE_URL);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", "X-CMC_PRO_API_KEY": key },
      signal: controller.signal,
    });
    if (response.status === 429) throw new Error("CoinMarketCap rate limit reached (HTTP 429).");
    if (!response.ok) throw new Error(`CoinMarketCap returned HTTP ${response.status}.`);
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("CoinMarketCap response exceeded the size limit.");
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error("CoinMarketCap returned an invalid JSON response."); }
    const status = asRecord(asRecord(body)?.status);
    if (typeof status?.error_code === "number" && status.error_code !== 0) {
      const message = typeof status.error_message === "string" ? status.error_message.slice(0, 200) : "unknown error";
      throw new Error(`CoinMarketCap refused the request: ${message}`);
    }
    return { body, text, sourceUrl: url.toString(), retrievedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error(`CoinMarketCap request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function checkSlugs(slugs: readonly string[]): string[] {
  const unique = [...new Set(slugs.map((slug) => slug.trim().toLowerCase()))];
  if (unique.length < 1 || unique.length > 100 || unique.some((slug) => !SLUG.test(slug))) {
    throw new Error("Invalid CoinMarketCap RWA slugs.");
  }
  return unique;
}

/** Latest quotes for several assets in one request (one credit for up to 250 assets). */
export async function fetchCmcRwaQuotes(slugs: readonly string[]): Promise<Map<string, CmcRwaQuote>> {
  const { body } = await cmcGet("/v5/real-world-assets/quotes/latest", { rwa_slug: checkSlugs(slugs).join(","), skip_invalid: "true" });
  return parseCmcRwaQuotes(body);
}

/** Logos for several assets in one request. */
export async function fetchCmcRwaLogos(slugs: readonly string[]): Promise<Map<string, { name: string; logoUrl: string }>> {
  const { body } = await cmcGet("/v5/real-world-assets/info", { rwa_slug: checkSlugs(slugs).join(","), skip_invalid: "true" });
  return parseCmcRwaLogos(body);
}

/** Evidence for one market: the asset's latest quote, accepted only if it is fresh for the observation time. */
export async function cmcRwaQuoteEvidence(slug: string, observationMs: number): Promise<DataSourceResult<CmcRwaQuote>> {
  const [checked] = checkSlugs([slug]);
  const { body, text, sourceUrl, retrievedAt } = await cmcGet("/v5/real-world-assets/quotes/latest", { rwa_slug: checked });
  const quote = parseCmcRwaQuotes(body).get(checked);
  if (!quote) throw new Error(`CoinMarketCap returned no quote for ${checked}.`);
  checkQuoteFreshness(quote, observationMs, Date.parse(retrievedAt));
  return {
    provider: "coinmarketcap-rwa",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: quote,
  };
}

// ---------- Treasury funds listed as ordinary CoinMarketCap coins (BUIDL, BENJI, USYC, OUSG, USDY) ----------

/** Metric for a coin listing: its market cap in USD (for a treasury fund, the value held in the fund). */
export const CMC_COIN_METRICS = ["market_cap"] as const;

export type CmcCoinQuote = {
  slug: string;
  name: string;
  symbol: string;
  cmc_id: number;
  market_cap: number | null;
  /** The price change over the last 7 days, in percent (can be negative). */
  percent_change_7d: number | null;
  /** The coin's place by market cap on CoinMarketCap (1 is the largest). */
  cmc_rank: number | null;
  last_updated: string;
  /** CoinMarketCap's own logo address for this coin. */
  logo: string;
};

/** Pure: coin quotes from /v2/cryptocurrency/quotes/latest (data keyed by id), keyed by slug. */
export function parseCmcCoinQuotes(body: unknown): Map<string, CmcCoinQuote> {
  const quotes = new Map<string, CmcCoinQuote>();
  for (const row of assetRows(body)) {
    const slug = typeof row.slug === "string" ? row.slug.toLowerCase() : "";
    const id = typeof row.id === "number" && Number.isInteger(row.id) && row.id > 0 ? row.id : null;
    const usd = asRecord(asRecord(row.quote)?.USD);
    const updatedText = typeof usd?.last_updated === "string" ? usd.last_updated : row.last_updated;
    const updated = typeof updatedText === "string" ? Date.parse(updatedText) : NaN;
    if (!SLUG.test(slug) || id === null || !Number.isFinite(updated)) continue;
    quotes.set(slug, {
      slug,
      name: typeof row.name === "string" ? row.name : slug,
      symbol: typeof row.symbol === "string" ? row.symbol : "",
      cmc_id: id,
      market_cap: positive(usd?.market_cap),
      percent_change_7d: typeof usd?.percent_change_7d === "number" && Number.isFinite(usd.percent_change_7d) ? usd.percent_change_7d : null,
      cmc_rank: typeof row.cmc_rank === "number" && Number.isInteger(row.cmc_rank) && row.cmc_rank > 0 ? row.cmc_rank : null,
      last_updated: new Date(updated).toISOString(),
      logo: `https://s2.coinmarketcap.com/static/img/coins/64x64/${id}.png`,
    });
  }
  return quotes;
}

/** Latest quotes for several coins in one request (one credit per 100 coins). */
export async function fetchCmcCoinQuotes(slugs: readonly string[]): Promise<Map<string, CmcCoinQuote>> {
  const { body } = await cmcGet("/v2/cryptocurrency/quotes/latest", { slug: checkSlugs(slugs).join(","), skip_invalid: "true" });
  return parseCmcCoinQuotes(body);
}

/** Evidence for one coin market, accepted only if CoinMarketCap's quote is fresh for the observation time. */
export async function cmcCoinQuoteEvidence(slug: string, observationMs: number): Promise<DataSourceResult<CmcCoinQuote>> {
  const [checked] = checkSlugs([slug]);
  const { body, text, sourceUrl, retrievedAt } = await cmcGet("/v2/cryptocurrency/quotes/latest", { slug: checked });
  const quote = parseCmcCoinQuotes(body).get(checked);
  if (!quote) throw new Error(`CoinMarketCap returned no quote for ${checked}.`);
  checkQuoteFreshness(quote, observationMs, Date.parse(retrievedAt));
  return {
    provider: "coinmarketcap-rwa",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: quote,
  };
}

// ---------- Owner, 28 Dec 2026: head-to-head tokenised assets and a category's total value (RWA) ----------

/**
 * tokenized_market_cap_lead: one asset's total tokenised market cap minus another's (query.rwaSlug against
 * query.versusRwaSlug), above 0 when the first is worth more. category_market_cap: the total market cap of a
 * CoinMarketCap category named in query.cmcCategory, such as "Tokenized Treasury Bonds (T-Bonds)".
 */
export const CMC_RWA_EXTRA_METRICS = ["tokenized_market_cap_lead", "category_market_cap"] as const;

/** Evidence for a head-to-head market: both assets' quotes in one request, each fresh for the observation time. */
export async function cmcRwaLeadEvidence(slug: string, versusSlug: string, observationMs: number): Promise<DataSourceResult<{
  slug: string; versus_slug: string; tokenized_market_cap: number; versus_tokenized_market_cap: number; tokenized_market_cap_lead: number; last_updated: string;
}>> {
  const [first, second] = checkSlugs([slug, versusSlug]);
  if (!second) throw new Error("A head-to-head market needs two different CoinMarketCap RWA slugs.");
  const { body, text, sourceUrl, retrievedAt } = await cmcGet("/v5/real-world-assets/quotes/latest", { rwa_slug: `${first},${second}` });
  const quotes = parseCmcRwaQuotes(body);
  const a = quotes.get(first);
  const b = quotes.get(second);
  if (!a?.tokenized_market_cap || !b?.tokenized_market_cap) throw new Error(`CoinMarketCap returned no tokenised market cap for ${first} or ${second}.`);
  const nowMs = Date.parse(retrievedAt);
  checkQuoteFreshness(a, observationMs, nowMs);
  checkQuoteFreshness(b, observationMs, nowMs);
  return {
    provider: "coinmarketcap-rwa",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: {
      slug: first, versus_slug: second,
      tokenized_market_cap: a.tokenized_market_cap, versus_tokenized_market_cap: b.tokenized_market_cap,
      tokenized_market_cap_lead: a.tokenized_market_cap - b.tokenized_market_cap,
      last_updated: [a.last_updated, b.last_updated].sort()[0],
    },
  };
}

export type CmcCategory = { id: string; name: string; market_cap: number | null; last_updated: string };

/** Pure: the categories in a /v1/cryptocurrency/categories reply. Rows without a name or a usable time are dropped. */
export function parseCmcCategories(body: unknown): CmcCategory[] {
  const data = asRecord(body)?.data;
  const rows = Array.isArray(data) ? data.map(asRecord).filter((row): row is Record<string, unknown> => row !== null) : [];
  const categories: CmcCategory[] = [];
  for (const row of rows) {
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const updated = typeof row.last_updated === "string" ? Date.parse(row.last_updated) : NaN;
    if (!name || !Number.isFinite(updated)) continue;
    categories.push({ id: String(row.id ?? ""), name, market_cap: positive(row.market_cap), last_updated: new Date(updated).toISOString() });
  }
  return categories;
}

/** Pure: the one category with exactly this name (case and spacing ignored). */
export function findCmcCategory(categories: readonly CmcCategory[], name: string): CmcCategory {
  const key = name.trim().toLowerCase().replace(/\s+/g, " ");
  const matches = categories.filter((category) => category.name.toLowerCase().replace(/\s+/g, " ") === key);
  if (matches.length !== 1) throw new Error(`CoinMarketCap has ${matches.length === 0 ? "no" : "more than one"} category named "${name.slice(0, 80)}".`);
  return matches[0];
}

/** Every category's latest market cap (one request, one credit). */
export async function fetchCmcCategories(): Promise<{ categories: CmcCategory[]; text: string; sourceUrl: string; retrievedAt: string }> {
  const { body, text, sourceUrl, retrievedAt } = await cmcGet("/v1/cryptocurrency/categories", { limit: "5000" });
  return { categories: parseCmcCategories(body), text, sourceUrl, retrievedAt };
}

/** Evidence for a category market: its latest total market cap, accepted only if fresh for the observation time. */
export async function cmcCategoryEvidence(name: string, observationMs: number): Promise<DataSourceResult<CmcCategory & { category_market_cap: number }>> {
  const { categories, text, sourceUrl, retrievedAt } = await fetchCmcCategories();
  const category = findCmcCategory(categories, name);
  if (!category.market_cap) throw new Error(`CoinMarketCap has no market cap for the "${category.name}" category right now.`);
  checkQuoteFreshness(category, observationMs, Date.parse(retrievedAt));
  return {
    provider: "coinmarketcap-rwa",
    sourceUrl,
    retrievedAt,
    contentHash: createHash("sha256").update(text).digest("hex"),
    data: { ...category, category_market_cap: category.market_cap },
  };
}
