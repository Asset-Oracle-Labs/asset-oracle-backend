import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";
import { countProviderCall } from "./providerCallCounter.js";
import { cleanApiKey } from "./ngnMarketProvider.js";

/**
 * Other African exchanges (owner, 27 Dec 2026: RWA > African stocks): Johannesburg, Nairobi, Ghana, Egypt and the
 * BRVM, from Mansa's market data. Two ways in, so it costs nothing or stays under a set budget:
 * - MANSA_API_KEY (Mansa's own free Standard plan, 100 requests a day): used first when set.
 * - APIFY_API_TOKEN: Mansa's data through its Apify actor (mansalabs/african-stock-market-data), billed per result
 *   returned ($15 per 1,000 results, about $0.005 per run). Apify's free account gives $5 a month, so every run is
 *   counted in apify_spend and none starts once this network's month would pass MANSA_APIFY_MONTHLY_CAP_USD
 *   (default $2; testnet and mainnet each keep their own count, $4 together).
 * Markets read an index level (query.exchangeCode + query.indexName) or a share price (query.exchangeCode +
 * query.ticker). The data is up to 30 minutes delayed and has no dated history, so a market is read in the morning
 * before its exchange opens, when the latest value is the close it is about. Public pages credit Mansa Markets.
 */

export const MANSA_SOURCE = "mansa";
export const MANSA_METRICS = ["value"] as const;
const MANSA_BASE_URL = "https://mansaapi.com/api/v1/markets";
const APIFY_ACTOR = "mansalabs~african-stock-market-data";
const APIFY_URL = `https://api.apify.com/v2/acts/${APIFY_ACTOR}/run-sync-get-dataset-items`;
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 5_000_000;
/** Apify's listed prices for this actor (27 Dec 2026). */
export const APIFY_USD_PER_RESULT = 0.015;
export const APIFY_USD_PER_RUN = 0.005;
/** How long after the observation time a latest value is still the close (every exchange here opens at 07:00 UTC or later). */
export const MANSA_MAX_READ_DELAY_MS = 50 * 60_000;
const EXCHANGE_CODE = /^[A-Z]{2,6}$/;
const TICKER = /^[A-Z0-9.]{1,15}$/;

export function mansaApiKey(): string | null {
  return cleanApiKey(process.env.MANSA_API_KEY);
}

export function apifyToken(): string | null {
  return cleanApiKey(process.env.APIFY_API_TOKEN);
}

export function mansaConfigured(): boolean {
  return mansaApiKey() !== null || apifyToken() !== null;
}

/** This network's monthly budget for Apify runs, in US dollars (default 2, never above 5). */
export function apifyMonthlyCapUsd(): number {
  const raw = Number(process.env.MANSA_APIFY_MONTHLY_CAP_USD);
  if (!Number.isFinite(raw) || raw <= 0) return 2;
  return Math.min(5, raw);
}

/** Pure: what a month of Apify use has cost so far. */
export function apifySpendUsd(spend: { runs: number; results: number }): number {
  return spend.runs * APIFY_USD_PER_RUN + spend.results * APIFY_USD_PER_RESULT;
}

/**
 * Pure: whether one more run fits under the cap. A run is assumed to return up to `expectedResults` rows (an
 * exchange's whole index list, or one share), so the cap is never passed by the run that crosses it.
 */
export function apifyRunFits(spend: { runs: number; results: number }, expectedResults: number, capUsd: number): boolean {
  return apifySpendUsd(spend) + APIFY_USD_PER_RUN + Math.max(1, expectedResults) * APIFY_USD_PER_RESULT <= capUsd + 1e-9;
}

export type MansaTarget = { exchangeCode: string; indexName?: string; ticker?: string };

function checkTarget(target: MansaTarget): MansaTarget {
  const exchangeCode = target.exchangeCode.trim().toUpperCase();
  if (!EXCHANGE_CODE.test(exchangeCode)) throw new Error("Mansa markets need query.exchangeCode, such as JSE or NSE.");
  const ticker = target.ticker?.trim().toUpperCase();
  const indexName = target.indexName?.trim();
  if (ticker && !TICKER.test(ticker)) throw new Error("query.ticker has an unexpected form.");
  if (!ticker && (!indexName || indexName.length < 2 || indexName.length > 60)) throw new Error("Mansa markets need query.indexName or query.ticker.");
  return { exchangeCode, ticker, indexName: ticker ? undefined : indexName };
}

/** Pure: the comparable form of an index name or code ("JSE Top 40" and "jse-top-40" match). */
export function nameKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Pure: a row's number, whatever the field is called in Mansa's API or the Apify actor's output. */
function rowNumber(row: Record<string, unknown>): number | null {
  for (const field of ["value", "currentPrice", "price", "close", "last", "level"]) {
    const number = Number(row[field]);
    if (row[field] !== undefined && row[field] !== null && Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

/** Pure: the rows of a reply (Mansa wraps them in data; Apify returns a bare list). */
export function replyRows(body: unknown): Record<string, unknown>[] {
  const list = Array.isArray(body) ? body
    : body && typeof body === "object" && Array.isArray((body as Record<string, unknown>).data) ? (body as Record<string, unknown>).data as unknown[]
      : [];
  return list.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
}

/**
 * Pure: the value for one target from the rows of a reply. A share is matched on its ticker. An index is matched on
 * its name or code: an exact match first, then a name that contains every word asked for (so "Top 40" finds
 * "FTSE/JSE Top 40 Index"); two different rows that both fit is refused rather than guessed.
 */
export function pickValue(rows: readonly Record<string, unknown>[], target: MansaTarget): { value: number; label: string; updatedAt: string | null } {
  const checked = checkTarget(target);
  const updatedOf = (row: Record<string, unknown>) => {
    for (const field of ["updated_at", "currentDateTime", "retrieved_at", "as_of"]) {
      const text = row[field];
      if (typeof text === "string" && Number.isFinite(Date.parse(text))) return new Date(Date.parse(text)).toISOString();
    }
    return null;
  };
  if (checked.ticker) {
    for (const row of rows) {
      const ticker = String(row.ticker ?? row.symbol ?? "").toUpperCase().replace(/^[A-Z]+:/, "");
      if (ticker !== checked.ticker) continue;
      if (row.status === "error") break;
      const value = rowNumber(row);
      if (value !== null) return { value, label: String(row.name ?? checked.ticker).slice(0, 80), updatedAt: updatedOf(row) };
    }
    throw new Error(`Mansa has no price for ${checked.exchangeCode}:${checked.ticker}.`);
  }
  const wanted = nameKey(checked.indexName!);
  const words = checked.indexName!.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const label = (row: Record<string, unknown>) => String(row.name ?? row.code ?? row.symbol ?? "");
  const exact = rows.filter((row) => [row.code, row.symbol, row.name].some((field) => typeof field === "string" && nameKey(field) === wanted));
  const loose = exact.length > 0 ? exact : rows.filter((row) => {
    const text = label(row).toLowerCase();
    return words.every((word) => new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`).test(text));
  });
  const withValues = loose.filter((row) => rowNumber(row) !== null);
  const distinct = new Set(withValues.map((row) => nameKey(label(row))));
  if (withValues.length === 0) {
    const clean = (text: string) => text.replace(/[^A-Za-z0-9 &/.()-]/g, "").trim().slice(0, 40);
    const listed = rows.slice(0, 20).map((row) => clean(label(row))).filter(Boolean);
    throw new Error(`Mansa has no ${checked.exchangeCode} index matching "${checked.indexName}"; it lists ${listed.length > 0 ? listed.join("; ") : "no indices"}.`);
  }
  if (distinct.size > 1) throw new Error(`More than one ${checked.exchangeCode} index matches "${checked.indexName}"; name it exactly.`);
  const row = withValues[0];
  return { value: rowNumber(row)!, label: label(row).slice(0, 80), updatedAt: updatedOf(row) };
}

async function readBody(response: Response, provider: string): Promise<{ body: unknown; text: string }> {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error(`${provider} response exceeded the size limit.`);
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new Error(`${provider} returned HTTP ${response.status} without JSON.`); }
  if (!response.ok) throw new Error(`${provider} returned HTTP ${response.status}.`);
  return { body, text };
}

async function timed<T>(work: (signal: AbortSignal) => Promise<T>, provider: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error(`${provider} request timed out.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// --- Apify budget (per network, per UTC month) ---------------------------------------------------------------------

async function db() {
  const { database } = await import("../config/database.js");
  return database;
}

let spendTableReady: Promise<void> | null = null;
function ensureSpendTable(): Promise<void> {
  spendTableReady ??= (async () => {
    const database = await db();
    await database.query(`
      CREATE TABLE IF NOT EXISTS apify_spend (
        month TEXT NOT NULL,
        actor TEXT NOT NULL,
        runs INTEGER NOT NULL DEFAULT 0,
        results INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (month, actor)
      )`);
  })().catch((error) => {
    spendTableReady = null;
    throw error;
  });
  return spendTableReady;
}

function utcMonth(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7);
}

async function readSpend(): Promise<{ runs: number; results: number }> {
  await ensureSpendTable();
  const database = await db();
  const rows = await database.query<{ runs: number; results: number }>(
    "SELECT runs, results FROM apify_spend WHERE month = $1 AND actor = $2", [utcMonth(), APIFY_ACTOR]);
  const row = rows.rows[0];
  return { runs: Number(row?.runs ?? 0), results: Number(row?.results ?? 0) };
}

/** Counted before the run (as the most it can cost), then corrected to the rows it really returned. */
async function addSpend(runs: number, results: number): Promise<void> {
  await ensureSpendTable();
  const database = await db();
  await database.query(
    `INSERT INTO apify_spend (month, actor, runs, results) VALUES ($1, $2, $3, $4)
     ON CONFLICT (month, actor) DO UPDATE SET runs = apify_spend.runs + $3, results = GREATEST(0, apify_spend.results + $4), updated_at = NOW()`,
    [utcMonth(), APIFY_ACTOR, runs, results]);
}

/** How many rows one run may return: a share is one row; an exchange's index list is assumed to be up to 40. */
export const APIFY_INDEX_ROWS_ASSUMED = 40;

// --- Reading -------------------------------------------------------------------------------------------------------

type Fetched = { rows: Record<string, unknown>[]; text: string; sourceUrl: string; retrievedAt: string; via: "mansa-api" | "apify" };

async function viaMansaApi(target: MansaTarget, key: string): Promise<Fetched> {
  const url = target.ticker
    ? `${MANSA_BASE_URL}/quotes?symbols=${encodeURIComponent(`${target.exchangeCode}:${target.ticker}`)}`
    : `${MANSA_BASE_URL}/exchanges/${encodeURIComponent(target.exchangeCode)}/indices`;
  countProviderCall(MANSA_SOURCE, target.ticker ? "quote" : "indices");
  const { body, text } = await timed((signal) => fetch(url, { headers: { accept: "application/json", authorization: `Bearer ${key}` }, signal })
    .then((response) => readBody(response, "Mansa")), "Mansa");
  return { rows: replyRows(body), text, sourceUrl: url, retrievedAt: new Date().toISOString(), via: "mansa-api" };
}

async function viaApify(target: MansaTarget, token: string): Promise<Fetched> {
  const expected = target.ticker ? 1 : APIFY_INDEX_ROWS_ASSUMED;
  const cap = apifyMonthlyCapUsd();
  const spend = await readSpend();
  if (!apifyRunFits(spend, expected, cap)) {
    throw new Error(`This month's Apify budget for Mansa data ($${cap.toFixed(2)}) would be passed (spent about $${apifySpendUsd(spend).toFixed(2)}); not read until next month.`);
  }
  // Counted first at the most it can cost, so two runs at once can't both slip under the cap.
  await addSpend(1, expected);
  const input = target.ticker
    ? { dataset: "quote", exchangeCode: target.exchangeCode, tickers: [target.ticker] }
    : { dataset: "indices", exchangeCode: target.exchangeCode };
  countProviderCall(MANSA_SOURCE, target.ticker ? "apify-quote" : "apify-indices");
  let fetched: { body: unknown; text: string };
  try {
    fetched = await timed((signal) => fetch(APIFY_URL, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
      signal,
    }).then((response) => readBody(response, "Apify")), "Apify");
  } catch (error) {
    // A failed run may still have been charged for its start; keep the run, drop the assumed rows.
    await addSpend(0, -expected).catch(() => undefined);
    throw error;
  }
  const rows = replyRows(fetched.body);
  await addSpend(0, rows.length - expected).catch(() => undefined);
  return { rows, text: fetched.text, sourceUrl: `https://apify.com/mansalabs/african-stock-market-data (${input.dataset} ${target.exchangeCode})`, retrievedAt: new Date().toISOString(), via: "apify" };
}

async function fetchTarget(target: MansaTarget): Promise<Fetched> {
  const key = mansaApiKey();
  if (key) return viaMansaApi(target, key);
  const token = apifyToken();
  if (token) return viaApify(target, token);
  throw new Error("Neither MANSA_API_KEY nor APIFY_API_TOKEN is set.");
}

/** The line each new market opens on. Index lists are read once per exchange, whatever the number of templates. */
export async function fetchMansaSpots(targets: ReadonlyArray<{ id: string } & MansaTarget>): Promise<Map<string, number>> {
  const spots = new Map<string, number>();
  const indexLists = new Map<string, Record<string, unknown>[] | null>();
  for (const raw of targets) {
    try {
      const target = checkTarget(raw);
      let rows: Record<string, unknown>[];
      if (target.ticker) {
        rows = (await fetchTarget(target)).rows;
      } else {
        if (!indexLists.has(target.exchangeCode)) {
          indexLists.set(target.exchangeCode, await fetchTarget(target).then((fetched) => fetched.rows, (error) => {
            console.error(`Could not read Mansa's ${target.exchangeCode} indices:`, error instanceof Error ? error.message : "Unknown error");
            return null;
          }));
        }
        const list = indexLists.get(target.exchangeCode);
        if (!list) continue;
        rows = list;
      }
      spots.set(raw.id, pickValue(rows, target).value);
    } catch (error) {
      console.error(`Could not read the line for ${raw.id}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return spots;
}

export type MansaReading = { exchange: string; index?: string; ticker?: string; label: string; value: number; updated_at: string | null; via: string; source_credit: "Mansa Markets" };

/** Evidence for one market, read within 50 minutes of its observation time (before its exchange opens). */
export async function mansaEvidence(target: MansaTarget, observationMs: number, nowMs: number = Date.now()): Promise<DataSourceResult<MansaReading>> {
  const checked = checkTarget(target);
  if (nowMs < observationMs) throw new Error("Too early to read Mansa for this observation time.");
  if (nowMs - observationMs > MANSA_MAX_READ_DELAY_MS) {
    throw new Error("Too late to read Mansa's latest value for this observation time (no dated history; its exchange may have opened); manual review needed.");
  }
  const fetched = await fetchTarget(checked);
  const picked = pickValue(fetched.rows, checked);
  return {
    provider: MANSA_SOURCE,
    sourceUrl: fetched.sourceUrl,
    retrievedAt: fetched.retrievedAt,
    contentHash: createHash("sha256").update(fetched.text).digest("hex"),
    data: {
      exchange: checked.exchangeCode, index: checked.indexName, ticker: checked.ticker, label: picked.label,
      value: picked.value, updated_at: picked.updatedAt, via: fetched.via, source_credit: "Mansa Markets",
    },
  };
}
