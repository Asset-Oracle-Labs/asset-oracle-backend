import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";
import { countProviderCall } from "./providerCallCounter.js";

/**
 * Nigerian Exchange (NGX) index markets from NGN Market's free API plan (owner, 27 Dec 2026: RWA > African stocks).
 * The free plan (3,000 calls a month, shared by every key on the account) gives:
 * - /v1/market/available-dates: each trading day's closing All-Share Index (ASI), newest first, so ASI markets
 *   settle on an exact dated close and can be read at any time afterwards.
 * - /v1/indices: every NGX index's latest value (NGX 30, Oil/Gas, Consumer Goods, Industrial, Insurance, Pension…),
 *   with no date. Sector markets are therefore read before the next trading session opens, when "latest" can only
 *   mean the close the market is about.
 * Single-share prices need NGN Market's paid Hobby plan and are not used. Public pages credit NGN Market as the source.
 * The key (NGN_MARKET_API_KEY, starts ngm_live_) is sent as a Bearer header and never stored.
 */

export const NGN_MARKET_SOURCE = "ngnmarket";
/** The All-Share Index, read from the dated daily closes. Any other value of query.stockIndex is an NGX index symbol. */
export const NGX_ALL_SHARE = "ASI";
export const NGN_MARKET_METRICS = ["close", "week_abs_change_pct"] as const;
export type NgnMarketMetric = typeof NGN_MARKET_METRICS[number];

const BASE_URL = "https://api.ngnmarket.com/v1";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const LAGOS_OFFSET_MS = 3_600_000;
/** NGX trades 10:00 to 14:30 Lagos time; a close is final by 15:00. */
const SESSION_OPEN_HOUR_LAGOS = 10;
const CLOSE_FINAL_HOUR_LAGOS = 15;
const INDEX_SYMBOL = /^[A-Z0-9]{2,20}$/;

/**
 * Pure: a pasted key, cleaned. A stray "Bearer " or quotes around it are dropped; the key itself is any run of letters,
 * digits and _ - . : (27 Dec 2026: a strict ngm_ pattern refused the real key, so the bot logged it as "not set").
 */
export function cleanApiKey(raw: string | undefined): string | null {
  const key = (raw ?? "").trim().replace(/^bearer\s+/i, "").replace(/^["']|["']$/g, "").trim();
  return /^[A-Za-z0-9_\-.:]{8,200}$/.test(key) ? key : null;
}

export function ngnMarketKey(): string | null {
  return cleanApiKey(process.env.NGN_MARKET_API_KEY);
}

/** For the run log: whether the key is missing or set in a form the bot can't use (never the key itself). */
export function ngnMarketKeyProblem(): string {
  return process.env.NGN_MARKET_API_KEY?.trim() ? "set but not in a form the bot can use (letters, digits, _ - . : only)" : "not set";
}

/** Pure: the Lagos calendar date (YYYY-MM-DD) and hour of a moment. */
export function lagosDateHour(ms: number): { date: string; hour: number } {
  const shifted = new Date(ms + LAGOS_OFFSET_MS);
  return { date: shifted.toISOString().slice(0, 10), hour: shifted.getUTCHours() };
}

/**
 * Pure: the trading day whose close an observation time is about. Before 15:00 Lagos it is the last trading day
 * before that Lagos date (the reading at 07:00 Lagos means "yesterday's close"); from 15:00 on, that day itself.
 * Returns the newest close dated on or before the cut-off, or null when none is in the list.
 */
export function closeForObservation(closes: ReadonlyArray<{ date: string; asi: number }>, observationMs: number): { date: string; asi: number } | null {
  const { date, hour } = lagosDateHour(observationMs);
  const inclusive = hour >= CLOSE_FINAL_HOUR_LAGOS;
  let best: { date: string; asi: number } | null = null;
  for (const row of closes) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !Number.isFinite(row.asi) || row.asi <= 0) continue;
    if (inclusive ? row.date > date : row.date >= date) continue;
    if (!best || row.date > best.date) best = row;
  }
  return best;
}

/**
 * Pure: when the first NGX session after an observation time opens (10:00 Lagos on the next weekday, or the same day
 * if the observation is a weekday morning before 10:00). Public holidays are not known here; a holiday only means the
 * latest value has not moved, which is still the close the market is about.
 */
export function nextSessionOpenMs(observationMs: number): number {
  const shifted = new Date(observationMs + LAGOS_OFFSET_MS);
  const day = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), SESSION_OPEN_HOUR_LAGOS));
  let candidate = day.getTime() - LAGOS_OFFSET_MS;
  if (candidate <= observationMs) candidate += 86_400_000;
  for (let guard = 0; guard < 7; guard++) {
    const weekday = new Date(candidate + LAGOS_OFFSET_MS).getUTCDay();
    if (weekday !== 0 && weekday !== 6) return candidate;
    candidate += 86_400_000;
  }
  return candidate;
}

/** Pure: read the dated ASI closes out of an /market/available-dates reply. */
export function parseAsiCloses(body: unknown): Array<{ date: string; asi: number }> {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : null;
  if (!record || record.success !== true) throw new Error(`NGN Market refused the request${errorCode(record)}.`);
  const outer = record.data && typeof record.data === "object" ? record.data as Record<string, unknown> : null;
  const rows = Array.isArray(outer?.data) ? outer!.data as unknown[] : [];
  const closes: Array<{ date: string; asi: number }> = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const date = String((row as Record<string, unknown>).date ?? "");
    const asi = Number((row as Record<string, unknown>).asi);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(asi) && asi > 0) closes.push({ date, asi });
  }
  if (closes.length === 0) throw new Error("NGN Market returned no dated All-Share closes.");
  return closes;
}

/**
 * NGX's own index symbols (its daily official list) and the other spellings seen for them, with the words of the
 * index's name. NGN Market's documentation shows NGXCONG and NGXINDG where NGX writes NGXCNSMRGDS and NGXINDUSTR, so
 * an index is found by any of its symbols, or else by its name.
 */
export const NGX_INDEX_ALIASES: Readonly<Record<string, { symbols: readonly string[]; nameWords: readonly string[] }>> = {
  NGX30: { symbols: ["NGX30"], nameWords: ["30"] },
  NGXOILGAS: { symbols: ["NGXOILGAS", "NGXOG"], nameWords: ["oil", "gas"] },
  // Not NGXCG: on NGX that is the Corporate Governance Index (28 Dec 2026, the reply matched two indices).
  NGXCNSMRGDS: { symbols: ["NGXCNSMRGDS", "NGXCONG"], nameWords: ["consumer", "goods"] },
  NGXINDUSTR: { symbols: ["NGXINDUSTR", "NGXINDG", "NGXIND"], nameWords: ["industrial"] },
  NGXINS: { symbols: ["NGXINS", "NGXINSURANCE"], nameWords: ["insurance"] },
  NGXPENSION: { symbols: ["NGXPENSION", "NGXPENS"], nameWords: ["pension"] },
  NGXBNK: { symbols: ["NGXBNK", "NGXBANKING"], nameWords: ["banking"] },
};

/** Pure: one index's latest value out of an /indices reply (matched on its symbol or a known alias, else its name). */
export function parseIndexValue(body: unknown, symbol: string): { symbol: string; name: string; value: number; change_pct: number | null } {
  const rows = indexRows(body);
  const wanted = symbol.trim().toUpperCase();
  const alias = NGX_INDEX_ALIASES[wanted];
  // The first spelling in the list that the reply has wins, so NGX's own symbol is never doubled by an alias.
  const order = [wanted, ...(alias?.symbols ?? [])];
  const firstSymbol = order.find((name) => rows.some((item) => rowSymbol(item) === name));
  const bySymbol = firstSymbol ? rows.filter((item) => rowSymbol(item) === firstSymbol) : [];
  // Name match only for a known index, and only when its words pick out exactly one row (never "Pension Broad").
  const byName = bySymbol.length > 0 || !alias ? [] : rows.filter((item) => {
    const words = String(item.name ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return alias.nameWords.every((word) => words.includes(word)) && !words.includes("broad") && !words.includes("capped");
  });
  const matches = bySymbol.length > 0 ? bySymbol : byName;
  if (matches.length > 1) throw new Error(`More than one NGN Market index matches ${wanted}.`);
  const item = matches[0];
  const value = item ? rowValue(item) : null;
  if (!item || value === null) throw new Error(`NGN Market has no value for the ${wanted} index; it lists ${listedIndices(rows)}.`);
  const change = numberOf(item.change_pct ?? item.changePercent ?? item.change_percent);
  return { symbol: wanted, name: String(item.name ?? wanted).slice(0, 80), value, change_pct: change };
}

/**
 * Pure: the index rows of an /indices reply. The documentation shows a bare list in data, but other NGN Market
 * replies wrap theirs once more (data.data), so a list one level down is taken as well.
 */
export function indexRows(body: unknown): Record<string, unknown>[] {
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (!record || record.success === false) throw new Error(`NGN Market refused the request${errorCode(record)}.`);
  let list: unknown[] = [];
  if (Array.isArray(record.data)) list = record.data;
  else if (record.data && typeof record.data === "object") {
    const inner = record.data as Record<string, unknown>;
    const key = ["data", "indices", "items", "results"].find((name) => Array.isArray(inner[name]))
      ?? Object.keys(inner).find((name) => Array.isArray(inner[name]));
    if (key) list = inner[key] as unknown[];
  }
  return list.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row));
}

function numberOf(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string" || !/^\s*-?[\d,]+(\.\d+)?\s*%?\s*$/.test(raw)) return null;
  const number = Number(raw.replace(/[,%\s]/g, ""));
  return Number.isFinite(number) ? number : null;
}

function rowSymbol(row: Record<string, unknown>): string {
  return String(row.symbol ?? row.code ?? row.ticker ?? "").trim().toUpperCase();
}

function rowValue(row: Record<string, unknown>): number | null {
  for (const field of ["value", "close", "current_value", "currentValue", "currentPrice", "level", "last"]) {
    const number = numberOf(row[field]);
    if (number !== null && number > 0) return number;
  }
  return null;
}

/** The symbols and names a reply listed, cleaned for a log line, so a mismatch can be fixed from the log. */
export function listedIndices(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return "no indices";
  const clean = (text: unknown) => String(text ?? "").replace(/[^A-Za-z0-9 &/.()-]/g, "").trim().slice(0, 40);
  const shown = rows.slice(0, 30).map((row) => `${clean(rowSymbol(row)) || "?"} (${clean(row.name) || "no name"}, ${rowValue(row) === null ? "no value" : "value"})`);
  return shown.join("; ") + (rows.length > 30 ? `; and ${rows.length - 30} more` : "");
}

function errorCode(record: Record<string, unknown> | null): string {
  const error = record?.error && typeof record.error === "object" ? record.error as Record<string, unknown> : null;
  const code = typeof error?.code === "string" && /^[A-Z_]{2,40}$/.test(error.code) ? error.code : "";
  return code ? ` (${code})` : "";
}

async function fetchNgnMarket(path: string, kind: string): Promise<{ body: unknown; text: string; sourceUrl: string; retrievedAt: string }> {
  const key = ngnMarketKey();
  if (!key) throw new Error(`NGN_MARKET_API_KEY is ${ngnMarketKeyProblem()}.`);
  const url = `${BASE_URL}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    countProviderCall(NGN_MARKET_SOURCE, kind);
    const response = await fetch(url, { headers: { accept: "application/json", authorization: `Bearer ${key}` }, signal: controller.signal });
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("NGN Market response exceeded the size limit.");
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error(`NGN Market returned HTTP ${response.status} without JSON.`); }
    if (!response.ok) throw new Error(`NGN Market returned HTTP ${response.status}${errorCode(body as Record<string, unknown>)}.`);
    return { body, text, sourceUrl: url, retrievedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error("NGN Market request timed out.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The dated ASI closes, newest first (one call covers a month and a half of trading days). */
export async function fetchAsiCloses(limit = 45): Promise<{ closes: Array<{ date: string; asi: number }>; text: string; sourceUrl: string; retrievedAt: string }> {
  const fetched = await fetchNgnMarket(`/market/available-dates?limit=${Math.min(365, Math.max(1, Math.floor(limit)))}`, "asi-closes");
  return { closes: parseAsiCloses(fetched.body), text: fetched.text, sourceUrl: fetched.sourceUrl, retrievedAt: fetched.retrievedAt };
}

/** Every NGX index's latest value (one call for all of them). */
export async function fetchNgxIndices(): Promise<{ body: unknown; text: string; sourceUrl: string; retrievedAt: string }> {
  return fetchNgnMarket("/indices", "indices");
}

/**
 * The line a new market opens on: the latest ASI close, or an index's latest value, keyed by stockIndex. Reads each
 * endpoint at most once, whatever the number of templates.
 */
export async function fetchNgnMarketSpots(indices: readonly string[]): Promise<Map<string, number>> {
  const spots = new Map<string, number>();
  const wanted = [...new Set(indices.map((index) => index.trim().toUpperCase()).filter((index) => INDEX_SYMBOL.test(index)))];
  if (wanted.includes(NGX_ALL_SHARE)) {
    const { closes } = await fetchAsiCloses(5);
    const newest = closes.reduce((best, row) => (row.date > best.date ? row : best));
    spots.set(NGX_ALL_SHARE, newest.asi);
  }
  const others = wanted.filter((index) => index !== NGX_ALL_SHARE);
  if (others.length > 0) {
    const { body } = await fetchNgxIndices();
    for (const index of others) {
      // One missing index skips only its template, and the log says why.
      try { spots.set(index, parseIndexValue(body, index).value); } catch (error) {
        console.error(`Could not read the NGX ${index} index:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
  }
  return spots;
}

export type NgnMarketReading = {
  index: string;
  metric: NgnMarketMetric;
  value: number;
  close_date?: string;
  start_close_date?: string;
  start_close?: number;
  end_close?: number;
  index_name?: string;
  read_before_session_ms?: number;
  source_credit: "NGN Market";
};

/**
 * Pure: the evidence value for an ASI market from the dated closes. "close": the close the observation is about.
 * "week_abs_change_pct": how far that close is from the close a week earlier, in percent, either way.
 */
export function asiReading(closes: ReadonlyArray<{ date: string; asi: number }>, metric: NgnMarketMetric, observationMs: number): NgnMarketReading {
  const end = closeForObservation(closes, observationMs);
  if (!end) throw new Error("NGN Market has no All-Share close for this observation time yet.");
  // The close the observation is about must be its own trading day: the last weekday before (or, after 15:00, on) the
  // observation date. A list that stops earlier is waited on, never settled on an older close.
  const expected = expectedCloseDate(observationMs);
  if (end.date < expected.earliest) throw new Error(`NGN Market has not filed the ${expected.earliest} All-Share close yet.`);
  if (metric === "close") return { index: NGX_ALL_SHARE, metric, value: end.asi, close_date: end.date, source_credit: "NGN Market" };
  const start = closeForObservation(closes, observationMs - 7 * 86_400_000);
  if (!start) throw new Error("NGN Market has no All-Share close for a week before this observation time.");
  const change = Math.abs(end.asi / start.asi - 1) * 100;
  return {
    index: NGX_ALL_SHARE, metric, value: Math.round(change * 10_000) / 10_000,
    close_date: end.date, end_close: end.asi, start_close_date: start.date, start_close: start.asi, source_credit: "NGN Market",
  };
}

/**
 * Pure: the earliest acceptable date for the close an observation is about. The previous weekday (or, from 15:00, the
 * same weekday); a public holiday on that day means the close before it, so up to 4 more days are allowed back.
 */
export function expectedCloseDate(observationMs: number): { earliest: string } {
  const { date, hour } = lagosDateHour(observationMs);
  let cursor = Date.parse(`${date}T00:00:00Z`);
  if (hour < CLOSE_FINAL_HOUR_LAGOS) cursor -= 86_400_000;
  for (let guard = 0; guard < 7; guard++) {
    const weekday = new Date(cursor).getUTCDay();
    if (weekday !== 0 && weekday !== 6) break;
    cursor -= 86_400_000;
  }
  return { earliest: new Date(cursor - 4 * 86_400_000).toISOString().slice(0, 10) };
}

/** Evidence for one NGX market, in the shape every provider uses. */
export async function ngnMarketEvidence(index: string, metric: string, observationMs: number, nowMs: number = Date.now()): Promise<DataSourceResult<NgnMarketReading>> {
  const symbol = index.trim().toUpperCase();
  if (!INDEX_SYMBOL.test(symbol)) throw new Error("NGN Market evidence needs an NGX index symbol in query.stockIndex.");
  if (!(NGN_MARKET_METRICS as readonly string[]).includes(metric)) throw new Error(`NGN Market has no metric ${metric}.`);
  if (nowMs < observationMs) throw new Error("Too early to read NGN Market for this observation time.");
  if (symbol === NGX_ALL_SHARE) {
    const fetched = await fetchAsiCloses(45);
    return {
      provider: NGN_MARKET_SOURCE,
      sourceUrl: fetched.sourceUrl,
      retrievedAt: fetched.retrievedAt,
      contentHash: createHash("sha256").update(fetched.text).digest("hex"),
      data: asiReading(fetched.closes, metric as NgnMarketMetric, observationMs),
    };
  }
  if (metric !== "close") throw new Error("Only the All-Share Index has a week-change metric.");
  // Sector indices have no dated history on the free plan: the latest value is the close only until the next session.
  const sessionOpen = nextSessionOpenMs(observationMs);
  if (nowMs >= sessionOpen) throw new Error("Too late to read NGN Market's latest index value for this observation time (the next NGX session has opened); manual review needed.");
  const fetched = await fetchNgxIndices();
  const reading = parseIndexValue(fetched.body, symbol);
  return {
    provider: NGN_MARKET_SOURCE,
    sourceUrl: fetched.sourceUrl,
    retrievedAt: fetched.retrievedAt,
    contentHash: createHash("sha256").update(fetched.text).digest("hex"),
    data: { index: symbol, metric: "close", value: reading.value, index_name: reading.name, read_before_session_ms: sessionOpen, source_credit: "NGN Market" },
  };
}
