import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";

/**
 * AssetClaw Markets API (https://api.assetclaw.xyz/v1, partner data for Asset Chain tokens). Read with the key in
 * ASSETCLAW_API_KEY (header x-api-key; never in a URL, so it cannot end up in logs or evidence).
 *
 * Metrics, for one token by contract address:
 * - median_price_change_24h_pct: how much the token's median hourly price over the 24 hours before the observation time
 *   differs from its median over the 24 hours before that, in percent. Each window uses 24 hourly closes from the
 *   token's pool (hourly candles, each hour carrying the last traded price forward); the median means one trade, or
 *   even several hours of pumping, in a thin pool cannot decide a market. The price is in the pool's own terms, so the
 *   quote token's USD price plays no part.
 *   Candles are kept for the life of the pool, so anyone can recompute it later.
 * - volume_change_24h_pct, trades_change_24h_pct: the USD volume (volUsd) or number of trades in the token's main pool
 *   over the 24 whole hours before the observation time, compared with the 24 hours before that, in percent. From the
 *   same hourly candles, so anyone can recompute it later.
 * - nft_sales_7d, nft_sales_24h: sales of an NFT collection (query.tokenAddress = the collection) in the 7 days or 24
 *   hours before the observation time, counted from the collection's activity (each sale has its time and transaction).
 * - nft_mints_7d, nft_mints_24h: new mints of the collection in the 7 days or 24 hours before the observation time.
 * - price_usd, volume_24h_usd, liquidity_usd, holders, market_cap_usd: AssetClaw's token figures. Read live close to
 *   the observation time, or later from AssetClaw's hourly history ("as of" the observation time).
 *
 * Every keyed response is signed by AssetClaw (Ed25519); the signature headers are kept with the evidence, so anyone
 * can check later that the figures came from AssetClaw unchanged (public key: GET /signing-key).
 */
const BASE_URL = (process.env.ASSETCLAW_API_URL?.trim() || "https://api.assetclaw.xyz/v1").replace(/\/+$/, "");
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 5_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A live figure is accepted only if read this close to its observation time. */
export const MAX_LIVE_READ_DELAY_MS = 45 * 60_000;
/** Each 24-hour window needs a traded price no older than this before its window (otherwise the token is not trading). */
const MAX_PRICE_AGE_MS = 7 * DAY_MS;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const ASSETCLAW_LIVE_METRICS = ["price_usd", "volume_24h_usd", "liquidity_usd", "holders", "market_cap_usd"] as const;
/** Metrics read from the token's main pool candles: the pool is pinned into the market when it is created. */
export const ASSETCLAW_POOL_METRICS = ["median_price_change_24h_pct", "volume_change_24h_pct", "trades_change_24h_pct"] as const;
/** Metrics on an NFT collection (query.tokenAddress = the collection's contract). */
export const ASSETCLAW_NFT_METRICS = ["nft_sales_7d", "nft_sales_24h", "nft_mints_7d", "nft_mints_24h"] as const;
/**
 * Chain-wide figures that need no token: AssetClaw's Asset Chain Pulse (0–100, from GET /chain) and the count of trades
 * of $500 or more over 24 hours (GET /whales). Their markets still carry the Genesis 625 collection as tokenAddress, so
 * the three Genesis markets travel together; the address is not used to read them.
 */
export const ASSETCLAW_CHAIN_METRICS = ["chain_pulse", "whale_trades_24h"] as const;
export const ASSETCLAW_METRICS = [...ASSETCLAW_POOL_METRICS, ...ASSETCLAW_NFT_METRICS, ...ASSETCLAW_CHAIN_METRICS, ...ASSETCLAW_LIVE_METRICS] as const;
/** The AssetClaw Genesis 625 collection, and the number of Claws there will ever be. */
export const GENESIS_625_COLLECTION = "0x518673e084a25c0d2a186794f4da0f87543ac0e2";
export const GENESIS_625_SUPPLY = 625;
/** The whale markets count trades of at least this many US dollars. */
export const WHALE_MIN_USD = 500;
/** A live Pulse read counts for the closing time only when it is taken within this long after it. */
export const PULSE_LIVE_TOLERANCE_MS = 20 * 60_000;
/** A Pulse history point counts for the closing time only when it is at most this long before it. */
export const PULSE_HISTORY_TOLERANCE_MS = 60 * 60_000;
export type AssetClawMetric = typeof ASSETCLAW_METRICS[number];

/** t = candle open time (ms), c = close (price1Per0), v = USD traded in the candle, n = number of trades. */
export type Candle = { t: number; c: number; v?: number; n?: number };

/** No new market on a token whose pools hold less than this (USD). ASSETCLAW_MIN_LIQUIDITY_USD changes it; 0 turns it off. */
export function minLiquidityUsd(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.ASSETCLAW_MIN_LIQUIDITY_USD?.trim() || 1000);
  return Number.isFinite(value) && value >= 0 ? value : 1000;
}

/** The AssetClaw partner tokens SHALOM and WNT. */
export const ASSETCLAW_PARTNER_TOKENS: ReadonlySet<string> = new Set([
  "0xf20f989caf263c513f9183b4fed88f14fc04c8db", // SHALOM
  "0xec6943bb984aed25ec96986898721a7f8ab6212e", // WNT
]);

export function isAssetClawPartnerToken(tokenAddress: string): boolean {
  return ASSETCLAW_PARTNER_TOKENS.has(tokenAddress.trim().toLowerCase());
}

/**
 * The pool minimum for one token. SHALOM and WNT need $500 (owner, 14 Dec 2026); ASSETCLAW_PARTNER_MIN_LIQUIDITY_USD
 * changes it. Every other token keeps minLiquidityUsd(). A lower general minimum (or 0, off) also applies to the partners.
 */
export function minLiquidityUsdFor(tokenAddress: string, env: NodeJS.ProcessEnv = process.env): number {
  const general = minLiquidityUsd(env);
  if (!isAssetClawPartnerToken(tokenAddress)) return general;
  const value = Number(env.ASSETCLAW_PARTNER_MIN_LIQUIDITY_USD?.trim() || 500);
  return Math.min(general, Number.isFinite(value) && value >= 0 ? value : 500);
}

/** Where and with which key to reach AssetClaw (for the price stream, which can't go through getJson). */
export function assetClawConnection(): { baseUrl: string; key: string } {
  return { baseUrl: BASE_URL, key: requireKey() };
}

function requireKey(): string {
  const key = process.env.ASSETCLAW_API_KEY?.trim();
  if (!key) throw new Error("ASSETCLAW_API_KEY is not set.");
  return key;
}

function checkAddress(value: string, label: string): string {
  if (!ADDRESS.test(value)) throw new Error(`AssetClaw ${label} is not a valid address.`);
  return value.toLowerCase();
}

/** AssetClaw's signature on one response (see the module comment). Null when the headers are missing. */
export type AssetClawSignature = { signature: string; signedAt: string; keyId: string; bodySha256: string; path: string };

/** Pure: the signature headers of a response, or null when any is missing. */
export function readSignature(headers: { get(name: string): string | null }, path: string): AssetClawSignature | null {
  const signature = headers.get("x-assetclaw-signature");
  const signedAt = headers.get("x-assetclaw-signed-at");
  const keyId = headers.get("x-assetclaw-key-id");
  const bodySha256 = headers.get("x-assetclaw-body-sha256");
  if (!signature || !signedAt || !keyId || !bodySha256) return null;
  return { signature, signedAt, keyId, bodySha256, path: `/v1${path}` };
}

async function getJson(path: string): Promise<{ body: unknown; text: string; sourceUrl: string; retrievedAt: string; signature: AssetClawSignature | null }> {
  const key = requireKey();
  const sourceUrl = `${BASE_URL}${path}`;
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(sourceUrl, { headers: { accept: "application/json", "x-api-key": key }, signal: controller.signal });
      if ((response.status === 429 || response.status >= 500) && attempt < 1) {
        const wait = Math.min(10, Number(response.headers.get("retry-after")) || 2);
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        continue;
      }
      if (response.status === 401) throw new Error("AssetClaw refused the API key (HTTP 401).");
      if (response.status === 429) throw new Error("AssetClaw rate limit reached (HTTP 429).");
      if (!response.ok) throw new Error(`AssetClaw returned HTTP ${response.status}.`);
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("AssetClaw response exceeded the size limit.");
      let body: unknown;
      try { body = JSON.parse(text); } catch { throw new Error("AssetClaw returned an invalid JSON response."); }
      if (!body || typeof body !== "object" || (body as { success?: unknown }).success !== true) {
        throw new Error("AssetClaw did not return a successful result.");
      }
      return { body: (body as { data?: unknown }).data, text, sourceUrl, retrievedAt: new Date().toISOString(), signature: readSignature(response.headers, path) };
    } catch (error) {
      if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
        throw new Error(`AssetClaw request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

const num = (value: unknown): number | null => {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

export type AssetClawToken = {
  address: string; symbol: string | null; mainPool: string | null; thinLiquidity: boolean;
  price_usd: number | null; volume_24h_usd: number | null; liquidity_usd: number | null; holders: number | null; market_cap_usd: number | null;
  /** Hidden on AssetClaw (spam or lookalike), verification removed for a scam, or verified profile. */
  hidden: boolean; revoked: boolean; verified: boolean;
  /** high, medium, watch or low (AssetClaw's safety checks); null when not given. */
  safetyLevel: string | null;
};

/** Pure: the fields we use from GET /tokens/{address}. */
export function parseAssetClawToken(data: unknown): AssetClawToken {
  const row = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const pool = typeof row.mainPool === "string" && ADDRESS.test(row.mainPool) ? row.mainPool.toLowerCase() : null;
  return {
    address: typeof row.address === "string" ? row.address.toLowerCase() : "",
    symbol: typeof row.symbol === "string" ? row.symbol : null,
    mainPool: pool,
    thinLiquidity: row.thinLiquidity === true,
    price_usd: num(row.priceUsd),
    volume_24h_usd: num(row.volume24h),
    liquidity_usd: num(row.liquidityUsd),
    holders: num(row.holders),
    market_cap_usd: num(row.marketCap),
    hidden: row.hidden === true,
    revoked: row.revoked === true,
    verified: row.verified === true,
    safetyLevel: typeof row.safetyLevel === "string" ? row.safetyLevel : null,
  };
}

/**
 * Pure: whether a new market may be opened on this token. Thin pools can be pushed at the settlement minute, so the
 * token needs a main pool, AssetClaw must not flag it as thin, hidden or revoked, its safety level must not be "low",
 * and its pools must hold at least the minimum liquidity.
 */
export function assetClawTokenEligible(token: AssetClawToken, minimumUsd: number): { ok: true } | { ok: false; reason: string } {
  if (!token.mainPool) return { ok: false, reason: "no pool" };
  if (token.hidden) return { ok: false, reason: "hidden on AssetClaw (spam or lookalike)" };
  if (token.revoked) return { ok: false, reason: "verification removed by AssetClaw" };
  if (token.safetyLevel === "low") return { ok: false, reason: "AssetClaw safety level low" };
  // The partner tokens go by our own dollar minimum ($500), not AssetClaw's thin-pool flag, which uses its own line.
  if (token.thinLiquidity && !isAssetClawPartnerToken(token.address)) return { ok: false, reason: "thin liquidity (AssetClaw)" };
  if (minimumUsd > 0 && (token.liquidity_usd === null || token.liquidity_usd < minimumUsd)) {
    return { ok: false, reason: `liquidity ${token.liquidity_usd === null ? "unknown" : `$${Math.round(token.liquidity_usd)}`} below $${minimumUsd}` };
  }
  return { ok: true };
}

export async function fetchAssetClawToken(tokenAddress: string): Promise<{ token: AssetClawToken; text: string; sourceUrl: string; retrievedAt: string; signature: AssetClawSignature | null }> {
  const address = checkAddress(tokenAddress, "token");
  const { body, text, sourceUrl, retrievedAt, signature } = await getJson(`/tokens/${address}`);
  return { token: parseAssetClawToken(body), text, sourceUrl, retrievedAt, signature };
}

/** Each token's current AssetClaw figures (for the thin-pool guard and to pin the pool when a market is created). */
export async function fetchAssetClawTokenInfo(tokenAddresses: readonly string[]): Promise<Map<string, AssetClawToken>> {
  const tokens = new Map<string, AssetClawToken>();
  for (const address of [...new Set(tokenAddresses.map((value) => value.toLowerCase()))]) {
    try {
      tokens.set(address, (await fetchAssetClawToken(address)).token);
    } catch (error) {
      console.error(`Could not read AssetClaw token ${address}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return tokens;
}

export type GenesisHolderAnswer = {
  holder: boolean; claws: number; block: number | null; checkedAt: string | null;
  signature: AssetClawSignature | null; body: string;
};

/**
 * AssetClaw's signed answer to "does this wallet hold an AssetClaw Genesis 625 NFT?" (balance read on Asset Chain at a
 * stated block). The raw body and signature are kept as proof when the holder booster is applied.
 */
export async function fetchGenesisHolder(wallet: string): Promise<GenesisHolderAnswer> {
  const address = checkAddress(wallet, "wallet");
  const { body, text, signature } = await getJson(`/genesis/holders/${address}`);
  const row = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const claws = num(row.claws) ?? 0;
  return {
    holder: row.holder === true || claws > 0, claws, block: num(row.block),
    checkedAt: typeof row.checkedAt === "string" ? row.checkedAt : null, signature, body: text,
  };
}

/** Every token listed on AssetClaw Markets, deepest pools first (for automatic token discovery). */
export async function fetchAssetClawTokenList(limit = 200): Promise<AssetClawToken[]> {
  const { body } = await getJson(`/tokens?sort=liquidity&limit=${Math.max(1, Math.min(200, Math.trunc(limit)))}`);
  const rows = Array.isArray(body) ? body : (body && typeof body === "object" && Array.isArray((body as { tokens?: unknown }).tokens) ? (body as { tokens: unknown[] }).tokens : []);
  return rows.map(parseAssetClawToken).filter((token) => ADDRESS.test(token.address));
}

/** Each token's deepest pool right now (used to pin the pool when a market is created). */
export async function fetchAssetClawMainPools(tokenAddresses: readonly string[]): Promise<Map<string, string>> {
  const pools = new Map<string, string>();
  for (const address of [...new Set(tokenAddresses.map((value) => value.toLowerCase()))]) {
    try {
      const { token } = await fetchAssetClawToken(address);
      if (token.mainPool) pools.set(address, token.mainPool);
      else console.error(`AssetClaw lists no pool for token ${address}.`);
    } catch (error) {
      console.error(`Could not read AssetClaw token ${address}:`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  return pools;
}

/** Pure: a time in ms from unix seconds, unix ms or an ISO date (AssetClaw gives times as ISO 8601). */
export function toMs(value: unknown): number | null {
  if (typeof value === "string" && value.trim() !== "" && !/^-?\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const n = num(value);
  if (n === null) return null;
  return n < 1e12 ? n * 1000 : n; // seconds → ms
}

/** Pure: the rows of a list response, whether the data is the list itself or a field of it (candles, history…). */
function listRows(data: unknown, fields: readonly string[]): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  const body = data as Record<string, unknown>;
  for (const field of fields) if (Array.isArray(body[field])) return body[field] as unknown[];
  const lists = Object.values(body).filter(Array.isArray);
  return lists.length === 1 ? lists[0] as unknown[] : [];
}

/**
 * Pure: hourly candles from GET /pairs/{pool}/candles (c = close). The time may be unix seconds, unix ms or ISO, and a
 * row may be an object (t/time/ts/timestamp, c/close) or an array [t, o, h, l, c, volUsd, trades].
 */
export function parseCandles(data: unknown): Candle[] {
  const rows = listRows(data, ["candles", "items", "rows", "data"]);
  const candles: Candle[] = [];
  for (const raw of rows) {
    let t: number | null; let c: number | null; let v: number | null; let n: number | null;
    if (Array.isArray(raw)) {
      t = toMs(raw[0]); c = num(raw[4]); v = num(raw[5]); n = num(raw[6]);
    } else if (raw && typeof raw === "object") {
      const row = raw as Record<string, unknown>;
      t = toMs(row.t ?? row.time ?? row.ts ?? row.timestamp ?? row.openTime ?? row.start);
      c = num(row.c ?? row.close);
      v = num(row.volUsd ?? row.volumeUsd ?? row.volume);
      n = num(row.trades ?? row.txns ?? row.count);
    } else continue;
    if (t === null || c === null || c <= 0) continue;
    candles.push({ t, c, ...(v !== null && v >= 0 ? { v } : {}), ...(n !== null && n >= 0 ? { n } : {}) });
  }
  if (rows.length > 0 && candles.length === 0) {
    // Shown in the server log, so a change in AssetClaw's candle format has a visible reason.
    const first = rows[0];
    const shape = Array.isArray(first) ? `array of ${first.length}` : first && typeof first === "object" ? Object.keys(first).join(",") : typeof first;
    console.warn(`AssetClaw candles: ${rows.length} rows but none could be read (first row: ${shape}).`);
  }
  return candles.sort((a, b) => a.t - b.t);
}

/** Pure: hourly US dollar prices from GET /tokens/{address}/history (hour or takenAt, priceUsd), oldest first. */
export function parseTokenHistory(data: unknown): { t: number; priceUsd: number }[] {
  const points: { t: number; priceUsd: number }[] = [];
  for (const raw of listRows(data, ["history", "snapshots", "rows", "items", "data"])) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const inner = row.snapshot && typeof row.snapshot === "object" ? row.snapshot as Record<string, unknown> : row;
    const t = toMs(inner.hour ?? inner.takenAt ?? inner.at ?? inner.t);
    const priceUsd = num(inner.priceUsd);
    if (t === null || priceUsd === null || !(priceUsd > 0)) continue;
    points.push({ t, priceUsd });
  }
  return points.sort((a, b) => a.t - b.t);
}

/**
 * Pure: the card chart from AssetClaw's hourly snapshots of the token's US dollar price: one price per hour over the
 * last day, carrying the last snapshot through missing hours (and from before the day, up to MAX_PRICE_AGE_MS). The
 * latest price ends the line, so the chart's last point is the price the card shows as "Now". Null with fewer than
 * two points.
 */
export function trendFromHistory(
  points: readonly { t: number; priceUsd: number }[],
  nowMs: number,
  latestPriceUsd: number | null,
): { trend: number[]; change24h: number | null } | null {
  const inWindow = points.filter((point) => point.t < nowMs && point.t >= nowMs - DAY_MS - MAX_PRICE_AGE_MS);
  const trend: number[] = [];
  let index = 0;
  let last: number | null = null;
  for (let hourEnd = nowMs - DAY_MS + HOUR_MS; hourEnd <= nowMs; hourEnd += HOUR_MS) {
    while (index < inWindow.length && inWindow[index].t < hourEnd) { last = inWindow[index].priceUsd; index++; }
    if (last !== null) trend.push(Number(last.toPrecision(6)));
  }
  if (latestPriceUsd !== null && latestPriceUsd > 0 && trend.length > 0) trend[trend.length - 1] = Number(latestPriceUsd.toPrecision(6));
  if (trend.length < 2) return null;
  const change = trend[0] > 0 ? ((trend[trend.length - 1] - trend[0]) / trend[0]) * 100 : null;
  return { trend, change24h: change === null ? null : Number(change.toFixed(2)) };
}

/**
 * Pure: the median of the token's hourly closing prices over [windowEnd − 24h, windowEnd). Each of the 24 hours takes
 * the close of the last candle that opened before the hour ended (so a quiet hour keeps the last traded price). The
 * candle price is the pool's price1Per0 (token1 per token0): for token1 it is inverted. Null if there is no traded
 * price within MAX_PRICE_AGE_MS before the window.
 */
export function medianPrice24h(candles: readonly Candle[], windowEndMs: number, tokenIsToken0: boolean): number | null {
  const start = windowEndMs - DAY_MS;
  const values: number[] = [];
  let index = 0;
  let last: number | null = null;
  for (let hourEnd = start + HOUR_MS; hourEnd <= windowEndMs; hourEnd += HOUR_MS) {
    while (index < candles.length && candles[index].t < hourEnd) {
      // A price older than MAX_PRICE_AGE_MS before the window does not count: the token was not trading.
      if (candles[index].t >= start - MAX_PRICE_AGE_MS) last = candles[index].c;
      index++;
    }
    if (last === null) continue;
    values.push(tokenIsToken0 ? last : 1 / last);
  }
  // At least half the window must have a price, so a pool created in the last hour cannot settle a market.
  if (values.length < 12) return null;
  // The median of the hourly prices: moving it takes holding the price for more than half the day, not one trade.
  values.sort((a, b) => a - b);
  const middle = values.length / 2;
  return Number.isInteger(middle) ? (values[middle - 1] + values[middle]) / 2 : values[Math.floor(middle)];
}

/** Pure: percent change of the last 24 hours' median hourly price over the 24 hours before it. */
export function medianChangePercent(candles: readonly Candle[], observationMs: number, tokenIsToken0: boolean) {
  const last = medianPrice24h(candles, observationMs, tokenIsToken0);
  const previous = medianPrice24h(candles, observationMs - DAY_MS, tokenIsToken0);
  const change = last !== null && previous !== null && previous > 0 ? Number((((last - previous) / previous) * 100).toFixed(4)) : null;
  return { median_last_24h: last, median_previous_24h: previous, median_price_change_24h_pct: change };
}

/**
 * Pure: USD volume and number of trades in the 24 whole hours before windowEnd (rounded down to the hour), from hourly
 * candles. Only candles that opened and ended inside the window count, so a later read gives the same answer.
 */
export function activity24h(candles: readonly Candle[], windowEndMs: number): { volume_usd: number; trades: number } {
  const end = Math.floor(windowEndMs / HOUR_MS) * HOUR_MS;
  const start = end - DAY_MS;
  let volume = 0;
  let trades = 0;
  for (const candle of candles) {
    if (candle.t < start || candle.t + HOUR_MS > end) continue;
    volume += candle.v ?? 0;
    trades += candle.n ?? 0;
  }
  return { volume_usd: Number(volume.toFixed(2)), trades };
}

/**
 * Pure: percent change in volume and trades between the last 24 whole hours before the observation time and the 24
 * hours before that. Null when the earlier day had nothing (no change can be measured from zero).
 */
export function activityChangePercent(candles: readonly Candle[], observationMs: number) {
  const last = activity24h(candles, observationMs);
  const previous = activity24h(candles, observationMs - DAY_MS);
  const change = (now: number, before: number) => (before > 0 ? Number((((now - before) / before) * 100).toFixed(4)) : null);
  return {
    volume_last_24h_usd: last.volume_usd, volume_previous_24h_usd: previous.volume_usd,
    trades_last_24h: last.trades, trades_previous_24h: previous.trades,
    volume_change_24h_pct: change(last.volume_usd, previous.volume_usd),
    trades_change_24h_pct: change(last.trades, previous.trades),
  };
}

export type NftSale = { ts: number; tokenId: string; txHash: string; paidUsd: number | null };

/** Pure: the sales in one page of GET /nfts/{collection}/activity (times as ISO or unix). */
export function parseNftSales(data: unknown): { sales: NftSale[]; oldestMs: number | null; rows: number } {
  const rows = Array.isArray(data) ? data : (data && typeof data === "object" && Array.isArray((data as { activity?: unknown }).activity) ? (data as { activity: unknown[] }).activity
    : data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items) ? (data as { items: unknown[] }).items : []);
  const sales: NftSale[] = [];
  let oldest: number | null = null;
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const ts = typeof row.ts === "string" ? Date.parse(row.ts) : (() => { const n = num(row.ts); return n === null ? NaN : (n < 1e12 ? n * 1000 : n); })();
    if (!Number.isFinite(ts)) continue;
    oldest = oldest === null ? ts : Math.min(oldest, ts);
    if (row.kind !== "sale") continue;
    sales.push({ ts, tokenId: String(row.tokenId ?? ""), txHash: String(row.txHash ?? ""), paidUsd: num(row.paidUsd) });
  }
  return { sales, oldestMs: oldest, rows: rows.length };
}

/** Pure: sales in [windowEnd − 7 days, windowEnd). */
export function nftSalesInWindow(sales: readonly NftSale[], windowEndMs: number, windowMs = 7 * DAY_MS): NftSale[] {
  const start = windowEndMs - windowMs;
  return sales.filter((sale) => sale.ts >= start && sale.ts < windowEndMs);
}

/** Pure: the rows of an activity page, or null when the body is not a list AssetClaw is known to send. */
function activityRows(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return null;
  const body = data as Record<string, unknown>;
  for (const field of ["activity", "items"]) if (Array.isArray(body[field])) return body[field] as unknown[];
  return null;
}

export type NftMint = { ts: number; tokenId: string; txHash: string };

/**
 * Pure: the mints in one page of GET /nfts/{collection}/activity. Null when the page is not a list we know, so an
 * unexpected body is never read as "no mints".
 */
export function parseNftMints(data: unknown): { mints: NftMint[]; oldestMs: number | null; rows: number } | null {
  const rows = activityRows(data);
  if (!rows) return null;
  const mints: NftMint[] = [];
  let oldest: number | null = null;
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const ts = toMs(row.ts);
    if (ts === null) continue;
    oldest = oldest === null ? ts : Math.min(oldest, ts);
    if (row.kind !== "mint") continue;
    mints.push({ ts, tokenId: String(row.tokenId ?? ""), txHash: String(row.txHash ?? "") });
  }
  return { mints, oldestMs: oldest, rows: rows.length };
}

export type PulseReading = { score: number; label: string | null; history: { t: number; score: number }[] };

const pulseScore = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && n >= 0 && n <= 100 ? n : null;
};

/**
 * Pure: AssetClaw's Asset Chain Pulse from GET /chain. The guide documents a 0–100 score with its history but not the
 * exact fields, so the common shapes are accepted: pulse as a number, or an object with score/value/pulse/current and
 * label/status, and history rows as objects (t/ts/time/timestamp/at, score/value/pulse/v) or [time, score] pairs.
 * Null when no score can be read.
 */
export function parseChainPulse(data: unknown): PulseReading | null {
  if (!data || typeof data !== "object") return null;
  const body = data as Record<string, unknown>;
  const raw = body.pulse;
  const pulse = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const score = pulse
    ? pulseScore(pulse.score ?? pulse.value ?? pulse.pulse ?? pulse.current ?? pulse.now)
    : pulseScore(raw);
  if (score === null) return null;
  const labelValue = pulse ? (pulse.label ?? pulse.status ?? pulse.mood ?? pulse.state) : (body.pulseLabel ?? null);
  const historyRows = Array.isArray(pulse?.history) ? pulse!.history as unknown[]
    : Array.isArray(body.pulseHistory) ? body.pulseHistory as unknown[] : [];
  const history: { t: number; score: number }[] = [];
  for (const row of historyRows) {
    if (Array.isArray(row)) {
      const t = toMs(row[0]);
      const value = pulseScore(row[1]);
      if (t !== null && value !== null) history.push({ t, score: value });
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const t = toMs(item.t ?? item.ts ?? item.time ?? item.timestamp ?? item.at);
    const value = pulseScore(item.score ?? item.value ?? item.pulse ?? item.v);
    if (t !== null && value !== null) history.push({ t, score: value });
  }
  history.sort((a, b) => a.t - b.t);
  return { score, label: typeof labelValue === "string" && labelValue.trim() ? labelValue.trim() : null, history };
}

/**
 * Pure: the Pulse at the closing time. The candidates are the latest history point at most an hour before it, and the
 * live score when it was read at most 20 minutes after it; the one nearer the closing time wins. Null when neither.
 */
export function pulseAt(reading: PulseReading, observationMs: number, readMs: number): { score: number; at: number; source: "history" | "live" } | null {
  const candidates: { score: number; at: number; source: "history" | "live" }[] = [];
  const point = [...reading.history].reverse().find((item) => item.t <= observationMs && item.t >= observationMs - PULSE_HISTORY_TOLERANCE_MS);
  if (point) candidates.push({ score: point.score, at: point.t, source: "history" });
  if (readMs >= observationMs && readMs - observationMs <= PULSE_LIVE_TOLERANCE_MS) candidates.push({ score: reading.score, at: readMs, source: "live" });
  candidates.sort((a, b) => Math.abs(a.at - observationMs) - Math.abs(b.at - observationMs));
  return candidates[0] ?? null;
}

export type WhaleTrade = { ts: number; usd: number; side: string | null; symbol: string | null; quoteSymbol: string | null; pool: string | null; txHash: string | null };

/**
 * Pure: the trades from GET /whales (largest trades over the last 7 days). Null when the body holds no list we know, so
 * an unexpected body is never read as "no trades".
 */
export function parseWhales(data: unknown): { trades: WhaleTrade[]; delayedMinutes: number; oldestMs: number | null; rows: number } | null {
  let rows: unknown[] | null = Array.isArray(data) ? data : null;
  const body = !Array.isArray(data) && data && typeof data === "object" ? data as Record<string, unknown> : {};
  if (!rows) for (const field of ["trades", "whales", "items", "data"]) if (Array.isArray(body[field])) { rows = body[field] as unknown[]; break; }
  if (!rows) return null;
  const trades: WhaleTrade[] = [];
  let oldest: number | null = null;
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const ts = toMs(row.ts ?? row.time ?? row.timestamp);
    const usd = num(row.usd ?? row.usdValue ?? row.valueUsd);
    if (ts === null || usd === null) continue;
    oldest = oldest === null ? ts : Math.min(oldest, ts);
    const token = row.token && typeof row.token === "object" ? row.token as Record<string, unknown> : {};
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
    trades.push({ ts, usd, side: text(row.side), symbol: text(token.symbol), quoteSymbol: text(row.quoteSymbol), pool: text(row.pool), txHash: text(row.txHash) });
  }
  trades.sort((a, b) => b.ts - a.ts);
  return { trades, delayedMinutes: Math.max(0, num(body.delayedMinutes) ?? 0), oldestMs: oldest, rows: rows.length };
}

/** Pure: trades of at least minUsd in [windowEnd − windowMs, windowEnd). */
export function whaleTradesInWindow(trades: readonly WhaleTrade[], windowEndMs: number, minUsd = WHALE_MIN_USD, windowMs = DAY_MS): WhaleTrade[] {
  const start = windowEndMs - windowMs;
  return trades.filter((trade) => trade.usd >= minUsd && trade.ts >= start && trade.ts < windowEndMs);
}

/** Pure: the fields we use from an hourly snapshot (GET /tokens/{address}?at=), or null. */
export function parseSnapshotAt(data: unknown): { values: Record<typeof ASSETCLAW_LIVE_METRICS[number], number | null>; ageSeconds: number | null; hour: string | null; block: number | null } | null {
  const row = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const snapshot = row.snapshot && typeof row.snapshot === "object" ? row.snapshot as Record<string, unknown> : null;
  if (!snapshot) return null;
  return {
    values: {
      price_usd: num(snapshot.priceUsd), volume_24h_usd: num(snapshot.volume24h), liquidity_usd: num(snapshot.liquidityUsd),
      holders: num(snapshot.holders), market_cap_usd: num(snapshot.marketCap),
    },
    ageSeconds: num(snapshot.ageSeconds),
    hour: typeof snapshot.hour === "string" ? snapshot.hour : null,
    block: num(snapshot.block),
  };
}

/** Evidence for one market or data feed. */
export async function assetClawEvidence(input: {
  metric: string; tokenAddress: string; poolAddress?: string; observationMs: number;
}): Promise<DataSourceResult<Record<string, unknown>>> {
  const token = checkAddress(input.tokenAddress, "token");
  const metric = input.metric.trim();
  const credit = "Data: AssetClaw Markets (assetclaw.xyz/markets)";
  if ((ASSETCLAW_POOL_METRICS as readonly string[]).includes(metric)) {
    if (!input.poolAddress) throw new Error("AssetClaw pool evidence requires query.poolAddress.");
    const pool = checkAddress(input.poolAddress, "pool");
    // Both windows must be over: a reading before the observation time is refused.
    if (Date.now() < input.observationMs) throw new Error("The 24-hour window has not ended yet.");
    const pair = await getJson(`/pairs/${pool}`);
    const pairRow = (pair.body && typeof pair.body === "object" ? pair.body : {}) as Record<string, unknown>;
    const token0 = String(pairRow.token0 ?? "").toLowerCase();
    const token1 = String(pairRow.token1 ?? "").toLowerCase();
    if (token0 !== token && token1 !== token) throw new Error(`Pool ${pool} does not trade token ${token}.`);
    const from = Math.floor((input.observationMs - 2 * DAY_MS - MAX_PRICE_AGE_MS) / 1000);
    const candles = await getJson(`/pairs/${pool}/candles?interval=1h&limit=2000&from=${from}`);
    const parsed = parseCandles(candles.body);
    const result = metric === "median_price_change_24h_pct"
      ? medianChangePercent(parsed, input.observationMs, token0 === token)
      : activityChangePercent(parsed, input.observationMs);
    // A thin pool can be pushed: check the pool depth AssetClaw recorded at the observation time (hourly history, from
    // 4 December 2026). Below the minimum, no automatic result; validators decide by hand.
    const depth = await getJson(`/tokens/${token}?at=${Math.floor(input.observationMs / 1000)}`).catch(() => null);
    const depthSnapshot = depth ? parseSnapshotAt(depth.body) : null;
    const liquidityAtObservation = depthSnapshot && depthSnapshot.ageSeconds !== null && depthSnapshot.ageSeconds <= 2 * 3_600
      ? depthSnapshot.values.liquidity_usd : null;
    const minimum = minLiquidityUsdFor(token);
    if (liquidityAtObservation !== null && minimum > 0 && liquidityAtObservation < minimum) {
      throw new Error(`The pool held only $${Math.round(liquidityAtObservation)} at the observation time (minimum $${minimum}); too thin to settle automatically.`);
    }
    return {
      provider: "assetclaw",
      sourceUrl: candles.sourceUrl,
      retrievedAt: candles.retrievedAt,
      contentHash: createHash("sha256").update(pair.text).update(candles.text).digest("hex"),
      data: {
        ...result, token, pool, token0, token1, candles_used: parsed.length, liquidity_at_observation_usd: liquidityAtObservation,
        observation_time: new Date(input.observationMs).toISOString(), credit,
        assetclaw_signatures: [pair.signature, candles.signature, depth?.signature ?? null].filter(Boolean),
      },
    };
  }
  if (metric === "nft_sales_7d" || metric === "nft_sales_24h") {
    const windowMs = metric === "nft_sales_7d" ? 7 * DAY_MS : DAY_MS;
    const label = metric === "nft_sales_7d" ? "7d" : "24h";
    if (Date.now() < input.observationMs) throw new Error(`The ${metric === "nft_sales_7d" ? "7-day" : "24-hour"} window has not ended yet.`);
    const page = await getJson(`/nfts/${token}/activity?limit=100`);
    const { sales, oldestMs, rows } = parseNftSales(page.body);
    // The newest 100 moves must reach back to the window's start, or some sales could be missed.
    if (rows >= 100 && (oldestMs === null || oldestMs > input.observationMs - windowMs)) {
      throw new Error("More than 100 NFT moves since the window started; the sales cannot all be counted from one page.");
    }
    const inWindow = nftSalesInWindow(sales, input.observationMs, windowMs);
    return {
      provider: "assetclaw",
      sourceUrl: page.sourceUrl,
      retrievedAt: page.retrievedAt,
      contentHash: createHash("sha256").update(page.text).digest("hex"),
      data: {
        collection: token, [metric]: inWindow.length,
        [`sales_volume_${label}_usd`]: Number(inWindow.reduce((sum, sale) => sum + (sale.paidUsd ?? 0), 0).toFixed(2)),
        sales: inWindow.map((sale) => ({ ts: new Date(sale.ts).toISOString(), tokenId: sale.tokenId, txHash: sale.txHash, paidUsd: sale.paidUsd })),
        window_start: new Date(input.observationMs - windowMs).toISOString(), window_end: new Date(input.observationMs).toISOString(),
        credit, assetclaw_signatures: [page.signature].filter(Boolean),
      },
    };
  }
  if (metric === "nft_mints_7d" || metric === "nft_mints_24h") {
    // nft_mints_24h (19 Dec 2026): the day after staking closes; the 7-day count stays for markets already open.
    const windowMs = metric === "nft_mints_7d" ? 7 * DAY_MS : DAY_MS;
    if (Date.now() < input.observationMs) throw new Error(`The ${metric === "nft_mints_7d" ? "7-day" : "24-hour"} window has not ended yet.`);
    const page = await getJson(`/nfts/${token}/activity?limit=100`);
    const parsed = parseNftMints(page.body);
    if (!parsed) throw new Error("AssetClaw's NFT activity came back in a shape we do not know; the mints cannot be counted.");
    if (parsed.rows >= 100 && (parsed.oldestMs === null || parsed.oldestMs > input.observationMs - windowMs)) {
      throw new Error("More than 100 NFT moves since the window started; the mints cannot all be counted from one page.");
    }
    const start = input.observationMs - windowMs;
    const inWindow = parsed.mints.filter((mint) => mint.ts >= start && mint.ts < input.observationMs);
    return {
      provider: "assetclaw",
      sourceUrl: page.sourceUrl,
      retrievedAt: page.retrievedAt,
      contentHash: createHash("sha256").update(page.text).digest("hex"),
      data: {
        collection: token, [metric]: inWindow.length,
        mints: inWindow.map((mint) => ({ ts: new Date(mint.ts).toISOString(), tokenId: mint.tokenId, txHash: mint.txHash })),
        window_start: new Date(start).toISOString(), window_end: new Date(input.observationMs).toISOString(),
        credit, assetclaw_signatures: [page.signature].filter(Boolean),
      },
    };
  }
  if (metric === "chain_pulse") {
    if (Date.now() < input.observationMs) throw new Error("The market has not closed yet.");
    const chain = await getJson("/chain");
    const reading = parseChainPulse(chain.body);
    if (!reading) throw new Error("AssetClaw's chain figures carried no Pulse score we can read.");
    const at = pulseAt(reading, input.observationMs, Date.parse(chain.retrievedAt));
    if (!at) throw new Error("No Pulse reading within an hour before the closing time, and the live score was read too late to count.");
    return {
      provider: "assetclaw",
      sourceUrl: chain.sourceUrl,
      retrievedAt: chain.retrievedAt,
      contentHash: createHash("sha256").update(chain.text).digest("hex"),
      data: {
        chain_pulse: at.score, pulse_label: at.source === "live" ? reading.label : null, pulse_time: new Date(at.at).toISOString(),
        pulse_source: at.source, observation_time: new Date(input.observationMs).toISOString(),
        credit, assetclaw_signatures: [chain.signature].filter(Boolean),
      },
    };
  }
  if (metric === "whale_trades_24h") {
    if (Date.now() < input.observationMs) throw new Error("The 24-hour window has not ended yet.");
    // AssetClaw keeps 7 days of whale trades: a window that has started to fall out of them cannot be counted.
    if (Date.now() - (input.observationMs - DAY_MS) > 7 * DAY_MS - HOUR_MS) throw new Error("The window is older than AssetClaw's 7 days of whale trades.");
    const page = await getJson(`/whales?min=${WHALE_MIN_USD}&limit=100`);
    const parsed = parseWhales(page.body);
    if (!parsed) throw new Error("AssetClaw's whale trades came back in a shape we do not know; they cannot be counted.");
    // A delayed feed (the free plan is 10 minutes behind) is complete for the window only once the delay has passed.
    if (Date.parse(page.retrievedAt) - parsed.delayedMinutes * 60_000 < input.observationMs) {
      throw new Error(`AssetClaw's whale trades are ${parsed.delayedMinutes} minutes behind; the window is not complete yet.`);
    }
    if (parsed.rows >= 100 && (parsed.oldestMs === null || parsed.oldestMs > input.observationMs - DAY_MS)) {
      throw new Error("More than 100 whale trades since the window started; they cannot all be counted from one page.");
    }
    const inWindow = whaleTradesInWindow(parsed.trades, input.observationMs);
    return {
      provider: "assetclaw",
      sourceUrl: page.sourceUrl,
      retrievedAt: page.retrievedAt,
      contentHash: createHash("sha256").update(page.text).digest("hex"),
      data: {
        whale_trades_24h: inWindow.length, min_usd: WHALE_MIN_USD,
        largest_trade_usd: inWindow.length ? Math.max(...inWindow.map((trade) => trade.usd)) : null,
        trades: inWindow.map((trade) => ({ ts: new Date(trade.ts).toISOString(), usd: trade.usd, side: trade.side, symbol: trade.symbol, quoteSymbol: trade.quoteSymbol, pool: trade.pool, txHash: trade.txHash })),
        delayed_minutes: parsed.delayedMinutes,
        window_start: new Date(input.observationMs - DAY_MS).toISOString(), window_end: new Date(input.observationMs).toISOString(),
        credit, assetclaw_signatures: [page.signature].filter(Boolean),
      },
    };
  }
  if (!(ASSETCLAW_LIVE_METRICS as readonly string[]).includes(metric)) throw new Error(`Unknown AssetClaw metric ${metric}.`);
  const live = await fetchAssetClawToken(token);
  if (Math.abs(Date.parse(live.retrievedAt) - input.observationMs) <= MAX_LIVE_READ_DELAY_MS) {
    return {
      provider: "assetclaw",
      sourceUrl: live.sourceUrl,
      retrievedAt: live.retrievedAt,
      contentHash: createHash("sha256").update(live.text).digest("hex"),
      data: { ...live.token, credit, assetclaw_signatures: [live.signature].filter(Boolean) },
    };
  }
  // Read late: AssetClaw's hourly history, "as of" the observation time. The snapshot must be from that hour.
  const at = await getJson(`/tokens/${token}?at=${Math.floor(input.observationMs / 1000)}`);
  const snapshot = parseSnapshotAt(at.body);
  if (!snapshot || snapshot.ageSeconds === null || snapshot.ageSeconds > 3_600) {
    throw new Error("AssetClaw has no hourly snapshot within an hour before the observation time (history starts on 4 December 2026).");
  }
  return {
    provider: "assetclaw",
    sourceUrl: at.sourceUrl,
    retrievedAt: at.retrievedAt,
    contentHash: createHash("sha256").update(at.text).digest("hex"),
    data: {
      address: token, ...snapshot.values, snapshot_hour: snapshot.hour, snapshot_block: snapshot.block,
      snapshot_age_seconds: snapshot.ageSeconds, observation_time: new Date(input.observationMs).toISOString(),
      credit, assetclaw_signatures: [at.signature].filter(Boolean),
    },
  };
}

/** What a median-price market's card shows from the moment it is listed. Never used to resolve the market. */
export type AssetClawListingSnapshot = {
  /** Median of the last 24 hourly prices at listing, in US dollars: the price the market compares against. */
  value: number;
  /** How that median moved against the 24 hours before it, in percent. */
  change24h?: number;
  /** The last 24 hourly prices in US dollars (oldest first), for the card's chart. */
  trend?: number[];
  at: string;
  basis: "median_24h_usd";
};

/**
 * Pure: the card snapshot from a pool's hourly candles. Pool prices are in the pool's own units, so they are turned
 * into US dollars with the token's live USD price (ratio to the latest pool price). Null without a USD price or enough
 * history.
 */
export function listingSnapshotFromCandles(
  candles: readonly Candle[],
  nowMs: number,
  tokenIsToken0: boolean,
  priceUsd: number | null,
): AssetClawListingSnapshot | null {
  if (priceUsd === null || !(priceUsd > 0)) return null;
  const inWindow = candles.filter((candle) => candle.t < nowMs);
  if (inWindow.length === 0) return null;
  const toToken = (c: number) => (tokenIsToken0 ? c : 1 / c);
  const latest = toToken(inWindow[inWindow.length - 1].c);
  if (!(latest > 0)) return null;
  const usdPerUnit = priceUsd / latest;
  const { median_last_24h: median, median_price_change_24h_pct: change } = medianChangePercent(inWindow, nowMs, tokenIsToken0);
  if (median === null) return null;
  // One price per hour over the last day, carrying the last traded price through quiet hours.
  const trend: number[] = [];
  let index = 0;
  let last: number | null = null;
  for (let hourEnd = nowMs - DAY_MS + HOUR_MS; hourEnd <= nowMs; hourEnd += HOUR_MS) {
    while (index < inWindow.length && inWindow[index].t < hourEnd) { last = inWindow[index].c; index++; }
    if (last !== null) trend.push(Number((toToken(last) * usdPerUnit).toPrecision(6)));
  }
  return {
    value: Number((median * usdPerUnit).toPrecision(6)),
    ...(change !== null ? { change24h: Number(change.toFixed(2)) } : {}),
    ...(trend.length >= 2 ? { trend } : {}),
    at: new Date(nowMs).toISOString(),
    basis: "median_24h_usd",
  };
}

/**
 * Pure: the card chart for a token, in US dollars: one price per hour over the last day, carrying the last traded
 * price through quiet hours (and from before the day when nothing traded in it). Needs no median, so thinly traded
 * tokens still get a chart. When the pool has no trade at all in the candles there is no chart (null): the card
 * never draws a line that no trade made.
 */
export function hourlyUsdTrend(
  candles: readonly Candle[],
  nowMs: number,
  tokenIsToken0: boolean,
  priceUsd: number | null,
): { trend: number[]; change24h: number | null } | null {
  if (priceUsd === null || !(priceUsd > 0)) return null;
  const inWindow = candles.filter((candle) => candle.t < nowMs);
  if (inWindow.length === 0) return null;
  const toToken = (c: number) => (tokenIsToken0 ? c : 1 / c);
  const latest = toToken(inWindow[inWindow.length - 1].c);
  if (!(latest > 0)) return null;
  const usdPerUnit = priceUsd / latest;
  const trend: number[] = [];
  let index = 0;
  let last: number | null = null;
  for (let hourEnd = nowMs - DAY_MS + HOUR_MS; hourEnd <= nowMs; hourEnd += HOUR_MS) {
    while (index < inWindow.length && inWindow[index].t < hourEnd) { last = inWindow[index].c; index++; }
    if (last !== null) trend.push(Number((toToken(last) * usdPerUnit).toPrecision(6)));
  }
  if (trend.length < 2) return null;
  const change = trend[0] > 0 ? ((trend[trend.length - 1] - trend[0]) / trend[0]) * 100 : null;
  return { trend, change24h: change === null ? null : Number(change.toFixed(2)) };
}

/**
 * The card chart for a token from AssetClaw's hourly snapshots of its US dollar price, read live. Works for any listed
 * token with history, thinly traded ones included; the last point is the token's live price. Null without history.
 */
export async function fetchAssetClawHistoryTrend(tokenAddress: string, nowMs: number): Promise<{ trend: number[]; change24h: number | null } | null> {
  const token = checkAddress(tokenAddress, "token");
  const from = Math.floor((nowMs - DAY_MS - MAX_PRICE_AGE_MS) / 1000);
  const [{ token: reading }, history] = await Promise.all([
    fetchAssetClawToken(token),
    getJson(`/tokens/${token}/history?from=${from}&limit=2000`),
  ]);
  return trendFromHistory(parseTokenHistory(history.body), nowMs, reading.price_usd);
}

/** The card chart for a token's pinned pool, read live from AssetClaw. Throws with the reason when it cannot. */
export async function fetchAssetClawTrend(tokenAddress: string, poolAddress: string, nowMs: number): Promise<{ trend: number[]; change24h: number | null } | null> {
  const token = checkAddress(tokenAddress, "token");
  const pool = checkAddress(poolAddress, "pool");
  const [{ token: reading }, pair] = await Promise.all([fetchAssetClawToken(token), getJson(`/pairs/${pool}`)]);
  const pairRow = (pair.body && typeof pair.body === "object" ? pair.body : {}) as Record<string, unknown>;
  const token0 = String(pairRow.token0 ?? "").toLowerCase();
  const token1 = String(pairRow.token1 ?? "").toLowerCase();
  if (token0 !== token && token1 !== token) throw new Error(`Pool ${pool} does not trade token ${token}.`);
  if (!(reading.price_usd !== null && reading.price_usd > 0)) throw new Error(`AssetClaw has no US dollar price for token ${token}.`);
  const from = Math.floor((nowMs - DAY_MS - MAX_PRICE_AGE_MS) / 1000);
  const candles = await getJson(`/pairs/${pool}/candles?interval=1h&limit=2000&from=${from}`);
  return hourlyUsdTrend(parseCandles(candles.body), nowMs, token0 === token, reading.price_usd);
}

/** The card snapshot for a token's pinned pool, read live from AssetClaw. Null when anything is missing. */
export async function fetchAssetClawListingSnapshot(tokenAddress: string, poolAddress: string, nowMs: number): Promise<AssetClawListingSnapshot | null> {
  const token = checkAddress(tokenAddress, "token");
  const pool = checkAddress(poolAddress, "pool");
  const [{ token: reading }, pair] = await Promise.all([fetchAssetClawToken(token), getJson(`/pairs/${pool}`)]);
  const pairRow = (pair.body && typeof pair.body === "object" ? pair.body : {}) as Record<string, unknown>;
  const token0 = String(pairRow.token0 ?? "").toLowerCase();
  const token1 = String(pairRow.token1 ?? "").toLowerCase();
  if (token0 !== token && token1 !== token) return null;
  const from = Math.floor((nowMs - 2 * DAY_MS - MAX_PRICE_AGE_MS) / 1000);
  const candles = await getJson(`/pairs/${pool}/candles?interval=1h&limit=2000&from=${from}`);
  return listingSnapshotFromCandles(parseCandles(candles.body), nowMs, token0 === token, reading.price_usd);
}

/**
 * A token's price candles in US dollars from GET /tokens/{address}/candles (AssetClaw's own chart: the main pair, turned
 * the right way round and converted to dollars at each moment through the quote token's stablecoin pool). Candles exist
 * only for periods with trades; c is the close in US dollars.
 */
export async function fetchAssetClawUsdCandles(tokenAddress: string, interval: "15s" | "30s" | "1m" | "5m" | "1h", fromMs: number, limit = 2000): Promise<Candle[]> {
  const token = checkAddress(tokenAddress, "token");
  const { body } = await getJson(`/tokens/${token}/candles?interval=${interval}&limit=${Math.max(1, Math.min(2000, Math.trunc(limit)))}&from=${Math.floor(fromMs / 1000)}`);
  return parseCandles(body);
}

/**
 * The card chart for a token from AssetClaw's US dollar candles: one price per hour over the last day, carrying the last
 * close through quiet hours, ending on the live price. Null without candles.
 */
export async function fetchAssetClawUsdCandleTrend(tokenAddress: string, nowMs: number): Promise<{ trend: number[]; change24h: number | null } | null> {
  const token = checkAddress(tokenAddress, "token");
  const [{ token: reading }, candles] = await Promise.all([
    fetchAssetClawToken(token),
    fetchAssetClawUsdCandles(token, "1h", nowMs - DAY_MS - MAX_PRICE_AGE_MS),
  ]);
  return trendFromHistory(candles.map((candle) => ({ t: candle.t, priceUsd: candle.c })), nowMs, reading.price_usd);
}

export type AssetClawPlan = { plan: string | null; planId: string | null; perMin: number | null; perDay: number | null };

/** Pure: our key's plan and limits from GET /me. The key itself, the wallet and usage are left out. */
export function parseAssetClawPlan(data: unknown): AssetClawPlan {
  const row = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return {
    plan: typeof row.plan === "string" ? row.plan.slice(0, 60) : null,
    planId: typeof row.planId === "string" ? row.planId.slice(0, 40) : null,
    perMin: num(row.perMin),
    perDay: num(row.perDay),
  };
}

let planCache: { at: number; value: Promise<AssetClawPlan | null> } | null = null;

/** Our AssetClaw key's plan and limits, cached for 5 minutes. Null when AssetClaw can't be asked. */
export function fetchAssetClawPlan(): Promise<AssetClawPlan | null> {
  if (planCache && Date.now() - planCache.at < 5 * 60_000) return planCache.value;
  const value = getJson("/me").then(({ body }) => parseAssetClawPlan(body)).catch((error) => {
    console.warn("AssetClaw plan:", error instanceof Error ? error.message : "Unknown error");
    return null;
  });
  planCache = { at: Date.now(), value };
  return value;
}

/**
 * What the blue Genesis card shows from the moment a Genesis market is listed (never used to resolve it): Claws minted
 * so far for the mint market, the Pulse now for the Pulse market, the latest trade of $500 or more for the whale market.
 */
export type GenesisCardSnapshot =
  | { kind: "mints"; minted: number | null; supply: number; lastMintAt: string | null; at: string }
  | { kind: "pulse"; score: number; label: string | null; at: string }
  | { kind: "whales"; lastUsd: number | null; lastSide: string | null; lastSymbol: string | null; lastAt: string | null; count7d: number; at: string };

/** Pure: the minted count from mint rows, as the highest numbered Claw minted (Claws are minted in order). */
export function mintedSoFar(mints: readonly NftMint[]): number | null {
  const ids = mints.map((mint) => Number(mint.tokenId)).filter((id) => Number.isInteger(id) && id > 0 && id <= GENESIS_625_SUPPLY);
  return ids.length ? Math.max(...ids) : null;
}

export async function fetchGenesisCardSnapshot(metric: string, nowMs: number): Promise<GenesisCardSnapshot | null> {
  const at = new Date(nowMs).toISOString();
  if (metric === "nft_mints_7d" || metric === "nft_mints_24h") {
    const page = await getJson(`/nfts/${GENESIS_625_COLLECTION}/activity?limit=100`);
    const parsed = parseNftMints(page.body);
    if (!parsed) return null;
    const last = parsed.mints.reduce<number | null>((max, mint) => (max === null || mint.ts > max ? mint.ts : max), null);
    return { kind: "mints", minted: mintedSoFar(parsed.mints), supply: GENESIS_625_SUPPLY, lastMintAt: last === null ? null : new Date(last).toISOString(), at };
  }
  if (metric === "chain_pulse") {
    const reading = parseChainPulse((await getJson("/chain")).body);
    return reading ? { kind: "pulse", score: reading.score, label: reading.label, at } : null;
  }
  if (metric === "whale_trades_24h") {
    const parsed = parseWhales((await getJson(`/whales?min=${WHALE_MIN_USD}&limit=100`)).body);
    if (!parsed) return null;
    const big = parsed.trades.filter((trade) => trade.usd >= WHALE_MIN_USD);
    const last = big[0] ?? null;
    return {
      kind: "whales", lastUsd: last?.usd ?? null, lastSide: last?.side ?? null, lastSymbol: last?.symbol ?? null,
      lastAt: last ? new Date(last.ts).toISOString() : null, count7d: big.length, at,
    };
  }
  return null;
}
