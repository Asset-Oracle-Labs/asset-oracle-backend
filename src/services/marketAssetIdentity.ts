import { database } from "../config/database.js";
import { defiLlamaProtocols } from "./dataProviders.js";
import { fetchCoinMarketsByIds } from "./coingeckoBulk.js";
import { fetchCmcCoinQuotes, fetchCmcRwaLogos } from "./coinmarketcapRwa.js";

export type MarketAssetIdentity = { name: string; logoUrl: string } | null;

type CacheEntry = { expiresAt: number; value: MarketAssetIdentity };
type ProtocolIndex = {
  expiresAt: number;
  bySlug: Map<string, MarketAssetIdentity>;
  rows: Array<{ slug: string; name: string; identity: NonNullable<MarketAssetIdentity> }>;
};

/** A good logo is kept for a day. */
const COIN_TTL_MS = 24 * 60 * 60 * 1000;
/** A failed lookup is remembered briefly, so a provider outage or rate limit is not hammered on every page view. */
const FAILURE_TTL_MS = 10 * 60 * 1000;
/**
 * CoinGecko (owner, 24 Dec 2026: 80% of the month's free credits used). A coin logo saved in the database in the last
 * week is used as it is, so a restart or a second server asks CoinGecko again only once a week; logos rarely change.
 * A coin CoinGecko answered for without a logo (an id it does not list, such as an Asset Chain token's) is asked about
 * once a day, not every 10 minutes; a failed request (rate limit, outage) waits 30 minutes.
 */
const COIN_STORED_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const COIN_NO_LOGO_TTL_MS = 24 * 60 * 60 * 1000;
const COIN_FAILURE_TTL_MS = 30 * 60 * 1000;
const PROTOCOL_TTL_MS = 6 * 60 * 60 * 1000;
/** Lookups requested in the same moment (one page of markets) are sent to CoinGecko as one request. */
const BATCH_DELAY_MS = 10;
const WARN_INTERVAL_MS = 60_000;
const IMAGE_HOSTS = [
  "assets.coingecko.com", "coin-images.coingecko.com", "icons.llamao.fi", "icons.llama.fi",
  // CoinMarketCap RWA logos (tokenized stocks, ETFs and treasuries).
  "s1.coinmarketcap.com", "s2.coinmarketcap.com", "s3.coinmarketcap.com",
];

const coinCache = new Map<string, CacheEntry>();
const inflightCoins = new Map<string, Promise<MarketAssetIdentity>>();
const queuedCoins = new Map<string, (value: MarketAssetIdentity) => void>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

let protocolCache: ProtocolIndex | null = null;
let protocolIndexPromise: Promise<ProtocolIndex | null> | null = null;
let protocolFailureUntil = 0;

const lastWarning = new Map<string, number>();

/** Failures used to be swallowed silently. Log them, but at most once a minute per cause. */
function warnThrottled(key: string, message: string, error?: unknown): void {
  const now = Date.now();
  if ((lastWarning.get(key) ?? 0) + WARN_INTERVAL_MS > now) return;
  lastWarning.set(key, now);
  console.warn(`[asset-identity] ${message}`, error instanceof Error ? error.message : "");
}

function safeHttpsImage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    if (!IMAGE_HOSTS.includes(url.hostname)) return null;
    return url.toString();
  } catch { return null; }
}

// ---- Stored fallback: the last good logo survives restarts and provider outages. ----

let storeReady: Promise<boolean> | null = null;

function ensureStore(): Promise<boolean> {
  storeReady ??= database.query(
    `CREATE TABLE IF NOT EXISTS market_asset_identity_cache (
       cache_key TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       logo_url TEXT NOT NULL,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
  ).then(() => true).catch((error) => {
    warnThrottled("store-init", "Could not prepare the stored logo cache; continuing without a stored fallback.", error);
    return false;
  });
  return storeReady;
}

async function readStored(key: string): Promise<MarketAssetIdentity> {
  try {
    if (!await ensureStore()) return null;
    const result = await database.query<{ name: string; logo_url: string }>(
      "SELECT name, logo_url FROM market_asset_identity_cache WHERE cache_key = $1",
      [key],
    );
    const row = result.rows[0];
    const logoUrl = row ? safeHttpsImage(row.logo_url) : null;
    return row && logoUrl ? { name: row.name, logoUrl } : null;
  } catch (error) {
    warnThrottled("store-read", "Could not read the stored logo cache.", error);
    return null;
  }
}

/** A stored logo (or the mark that CoinGecko has none) with the time it was saved, or null. */
async function readStoredRecord(key: string): Promise<{ identity: MarketAssetIdentity; savedAt: number } | null> {
  try {
    if (!await ensureStore()) return null;
    const result = await database.query<{ name: string; logo_url: string; updated_at: Date | string }>(
      "SELECT name, logo_url, updated_at FROM market_asset_identity_cache WHERE cache_key = $1",
      [key],
    );
    const row = result.rows[0];
    if (!row) return null;
    const savedAt = new Date(row.updated_at).getTime();
    if (!Number.isFinite(savedAt)) return null;
    const logoUrl = safeHttpsImage(row.logo_url);
    return { identity: logoUrl ? { name: row.name, logoUrl } : null, savedAt };
  } catch (error) {
    warnThrottled("store-read", "Could not read the stored logo cache.", error);
    return null;
  }
}

/** Remembers in the database that CoinGecko lists no logo for this coin, so other servers and restarts skip it. */
async function writeNoLogo(coinId: string): Promise<void> {
  try {
    if (!await ensureStore()) return;
    await database.query(
      `INSERT INTO market_asset_identity_cache (cache_key, name, logo_url, updated_at) VALUES ($1, $2, '', NOW())
       ON CONFLICT (cache_key) DO UPDATE SET updated_at = NOW()`,
      [`coin-none:${coinId}`, coinId],
    );
  } catch (error) {
    warnThrottled("store-write", "Could not save a missing logo to the stored cache.", error);
  }
}

async function writeStored(key: string, identity: NonNullable<MarketAssetIdentity>): Promise<void> {
  try {
    if (!await ensureStore()) return;
    await database.query(
      `INSERT INTO market_asset_identity_cache (cache_key, name, logo_url, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (cache_key) DO UPDATE SET name = EXCLUDED.name, logo_url = EXCLUDED.logo_url, updated_at = NOW()`,
      [key, identity.name, identity.logoUrl],
    );
  } catch (error) {
    warnThrottled("store-write", "Could not save a logo to the stored cache.", error);
  }
}

// ---- Coins: one CoinGecko request per batch, shared by everyone asking at the same time. ----

async function flushCoinQueue(): Promise<void> {
  const batch = new Map(queuedCoins);
  queuedCoins.clear();
  const ids = [...batch.keys()];
  let fetched: Map<string, { name: string; imageUrl: string | null }> | null = null;
  try {
    const rows = await fetchCoinMarketsByIds(ids);
    fetched = new Map([...rows].map(([id, row]) => [id, { name: row.name, imageUrl: row.imageUrl }]));
  } catch (error) {
    warnThrottled("coingecko", `CoinGecko logo lookup failed for ${ids.join(", ")}; using cached or stored logos.`, error);
  }
  for (const [id, resolve] of batch) {
    let value: MarketAssetIdentity = null;
    let ttl = COIN_FAILURE_TTL_MS;
    try {
      const row = fetched?.get(id);
      if (row?.imageUrl) {
        value = { name: row.name, logoUrl: row.imageUrl };
        ttl = COIN_TTL_MS;
        void writeStored(`coin:${id}`, value);
      } else {
        // Provider failed or has no logo: fall back to the last good one, in memory then in the database.
        value = coinCache.get(id)?.value ?? await readStored(`coin:${id}`);
        if (fetched) {
          // CoinGecko answered and has no logo for this coin: ask again tomorrow, not in 10 minutes.
          ttl = COIN_NO_LOGO_TTL_MS;
          if (!value) void writeNoLogo(id);
        }
      }
    } catch {
      value = null;
    }
    coinCache.set(id, { value, expiresAt: Date.now() + ttl });
    inflightCoins.delete(id);
    resolve(value);
  }
}

function requestCoin(key: string): Promise<MarketAssetIdentity> {
  const existing = inflightCoins.get(key);
  if (existing) return existing;
  const promise = new Promise<MarketAssetIdentity>((resolve) => { queuedCoins.set(key, resolve); });
  inflightCoins.set(key, promise);
  flushTimer ??= setTimeout(() => { flushTimer = null; void flushCoinQueue(); }, BATCH_DELAY_MS);
  return promise;
}

const inflightStored = new Map<string, Promise<MarketAssetIdentity | undefined>>();

/** A logo saved in the last week (or the mark that CoinGecko lists none for a day), or undefined to ask CoinGecko. */
function storedCoinIdentity(key: string): Promise<MarketAssetIdentity | undefined> {
  const existing = inflightStored.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const now = Date.now();
    const stored = await readStoredRecord(`coin:${key}`);
    if (stored?.identity && now - stored.savedAt < COIN_STORED_FRESH_MS) {
      coinCache.set(key, { value: stored.identity, expiresAt: Math.min(now + COIN_TTL_MS, stored.savedAt + COIN_STORED_FRESH_MS) });
      return stored.identity;
    }
    const none = await readStoredRecord(`coin-none:${key}`);
    if (none && now - none.savedAt < COIN_NO_LOGO_TTL_MS) {
      coinCache.set(key, { value: null, expiresAt: none.savedAt + COIN_NO_LOGO_TTL_MS });
      return null;
    }
    return undefined;
  })().finally(() => inflightStored.delete(key));
  inflightStored.set(key, promise);
  return promise;
}

async function getCoinIdentity(key: string): Promise<MarketAssetIdentity> {
  const cached = coinCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const stored = await storedCoinIdentity(key);
  if (stored !== undefined) return stored;
  return requestCoin(key);
}

// ---- CoinMarketCap RWA assets: logos change rarely, so one lookup a day per asset, kept in the database too. ----

const rwaCache = new Map<string, CacheEntry>();
const inflightRwa = new Map<string, Promise<MarketAssetIdentity>>();

async function getRwaIdentity(slug: string, kind: "rwa" | "coin" = "rwa"): Promise<MarketAssetIdentity> {
  const key = `${kind}:${slug}`;
  const cached = rwaCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const existing = inflightRwa.get(key);
  if (existing) return existing;
  const promise = (async () => {
    let value: MarketAssetIdentity = null;
    let ttl = FAILURE_TTL_MS;
    try {
      const row = kind === "rwa"
        ? (await fetchCmcRwaLogos([slug])).get(slug)
        : undefined;
      const coin = kind === "coin" ? (await fetchCmcCoinQuotes([slug])).get(slug) : undefined;
      const name = row?.name ?? coin?.name;
      const logoUrl = safeHttpsImage(row?.logoUrl ?? coin?.logo);
      if (name && logoUrl) {
        value = { name, logoUrl };
        ttl = COIN_TTL_MS;
        void writeStored(`cmc-${key}`, value);
      }
    } catch (error) {
      warnThrottled("coinmarketcap", `CoinMarketCap RWA logo lookup failed for ${slug}; using the stored logo.`, error);
    }
    if (!value) value = rwaCache.get(key)?.value ?? await readStored(`cmc-${key}`).catch(() => null);
    rwaCache.set(key, { value, expiresAt: Date.now() + ttl });
    inflightRwa.delete(key);
    return value;
  })();
  inflightRwa.set(key, promise);
  return promise;
}

// ---- DeFiLlama protocols ----

async function buildProtocolIndex(): Promise<ProtocolIndex> {
  const result = await defiLlamaProtocols();
  const rows = Array.isArray(result.data) ? result.data as Record<string, unknown>[] : [];
  const bySlug = new Map<string, MarketAssetIdentity>();
  const indexed: ProtocolIndex["rows"] = [];
  for (const row of rows) {
    if (typeof row.slug !== "string") continue;
    const name = typeof row.name === "string" ? row.name : row.slug;
    const logoUrl = safeHttpsImage(row.logo);
    const identity = logoUrl ? { name, logoUrl } : null;
    bySlug.set(row.slug.toLowerCase(), identity);
    if (identity) indexed.push({ slug: row.slug.toLowerCase(), name, identity });
  }
  return { bySlug, rows: indexed, expiresAt: Date.now() + PROTOCOL_TTL_MS };
}

async function getProtocolIndex(): Promise<ProtocolIndex | null> {
  if (protocolCache && protocolCache.expiresAt > Date.now()) return protocolCache;
  // After a failure keep serving the previous list (if any) instead of retrying on every request.
  if (Date.now() < protocolFailureUntil) return protocolCache;
  if (!protocolIndexPromise) {
    protocolIndexPromise = buildProtocolIndex()
      .then((value) => { protocolCache = value; return value as ProtocolIndex | null; })
      .catch((error) => {
        protocolFailureUntil = Date.now() + FAILURE_TTL_MS;
        warnThrottled("defillama", "DeFiLlama protocol list is unavailable; using stored logos.", error);
        return protocolCache;
      })
      .finally(() => { protocolIndexPromise = null; });
  }
  return protocolIndexPromise;
}

function titleFromSlug(slug: string): string {
  const words = slug.split(/[-_]+/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1));
  return words.join(" ") || slug;
}

async function getProtocolIdentity(slug: string): Promise<MarketAssetIdentity> {
  const index = await getProtocolIndex();
  const fromIndex = index?.bySlug.get(slug) ?? null;
  if (fromIndex) {
    void writeStored(`protocol:${slug}`, fromIndex);
    return fromIndex;
  }
  const stored = await readStored(`protocol:${slug}`);
  if (stored) return stored;
  if (index) return null; // The list loaded and has no logo for this protocol.
  // The list could not be loaded (for example it is too large or the provider is down).
  // Best effort: DeFiLlama serves protocol icons from a predictable address.
  const logoUrl = safeHttpsImage(`https://icons.llamao.fi/icons/protocols/${encodeURIComponent(slug)}`);
  return logoUrl ? { name: titleFromSlug(slug), logoUrl } : null;
}

function appearsAsExactPhrase(haystack: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[-_]+/g, "[\\s_-]+");
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, "i").test(haystack);
}

/**
 * Resolve the identity of the market subject, independently of the provider
 * used to collect resolution evidence. Only provider-hosted HTTPS images are returned.
 * This never throws: a missing logo must not break the public markets list.
 */
export async function getMarketAssetIdentity(input: {
  coinId?: string;
  protocol?: string;
  rwaSlug?: string;
  cmcSlug?: string;
  marketText?: string;
}): Promise<MarketAssetIdentity> {
  try {
    if (input.rwaSlug && /^[a-z0-9-]{1,100}$/.test(input.rwaSlug)) {
      return await getRwaIdentity(input.rwaSlug);
    }
    if (input.cmcSlug && /^[a-z0-9-]{1,100}$/.test(input.cmcSlug)) {
      return await getRwaIdentity(input.cmcSlug, "coin");
    }
    if (input.coinId && /^[a-z0-9-]{1,100}$/i.test(input.coinId)) {
      return await getCoinIdentity(input.coinId.toLowerCase());
    }
    if (input.protocol && /^[a-z0-9_-]{1,100}$/i.test(input.protocol)) {
      return await getProtocolIdentity(input.protocol.toLowerCase());
    }
    const marketText = input.marketText?.trim();
    if (!marketText) return null;
    const index = await getProtocolIndex();
    if (!index) return null;
    // Prefer the longest exact name/slug match to avoid matching generic short words.
    const matches = index.rows
      .filter((row) => row.name.length >= 4 && appearsAsExactPhrase(marketText, row.name))
      .sort((a, b) => b.name.length - a.name.length);
    return matches[0]?.identity ?? null;
  } catch (error) {
    warnThrottled("identity", "Asset identity lookup failed.", error);
    return null;
  }
}
