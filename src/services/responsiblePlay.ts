import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";

/**
 * Responsible play, chosen by each user for their own wallet: a daily stake limit, a cool-off (a short break) and
 * self-exclusion (a long break). The website enforces them; the contracts are open to anyone, so they are a strong
 * nudge, not a lock. Rules people expect from licensed operators:
 *  - lowering a limit, or taking a break, works at once;
 *  - raising or removing a limit waits 24 hours;
 *  - a break cannot be ended early.
 * Days follow Lagos time. The limit counts market stakes (the indexer's Staked events), in whole stablecoin units.
 */
export const LIMIT_RAISE_DELAY_MS = 24 * 3_600_000;
export const COOL_OFF_DAYS = [1, 7, 30] as const;
export const EXCLUSION_DAYS = [182, 365, 1825] as const;

export type PlaySettings = {
  dailyLimit: number | null;
  pendingLimit: { value: number | null; from: string } | null;
  coolOffUntil: string | null;
  excludedUntil: string | null;
};

type Row = {
  daily_limit: string | null; pending_limit: string | null; pending_limit_set: boolean; pending_from: Date | null;
  cool_off_until: Date | null; excluded_until: Date | null;
};

let ready: Promise<void> | null = null;
export function initializeResponsiblePlayStore(): Promise<void> {
  ready ??= database.query(`
    CREATE TABLE IF NOT EXISTS responsible_play (
      network TEXT NOT NULL,
      wallet TEXT NOT NULL,
      daily_limit NUMERIC,
      pending_limit NUMERIC,
      pending_limit_set BOOLEAN NOT NULL DEFAULT FALSE,
      pending_from TIMESTAMPTZ,
      cool_off_until TIMESTAMPTZ,
      excluded_until TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (network, wallet)
    )`).then(() => undefined).catch((error) => { ready = null; throw error; });
  return ready;
}

/** Pure: the settings in force at `now` (a waiting raise takes effect once its time comes). */
export function effectiveSettings(row: Row | undefined, now: number): PlaySettings {
  if (!row) return { dailyLimit: null, pendingLimit: null, coolOffUntil: null, excludedUntil: null };
  let dailyLimit = row.daily_limit === null ? null : Number(row.daily_limit);
  let pendingLimit: PlaySettings["pendingLimit"] = null;
  if (row.pending_limit_set && row.pending_from) {
    const value = row.pending_limit === null ? null : Number(row.pending_limit);
    if (row.pending_from.getTime() <= now) dailyLimit = value;
    else pendingLimit = { value, from: row.pending_from.toISOString() };
  }
  const future = (value: Date | null) => (value && value.getTime() > now ? value.toISOString() : null);
  return { dailyLimit, pendingLimit, coolOffUntil: future(row.cool_off_until), excludedUntil: future(row.excluded_until) };
}

/**
 * Pure: how a new limit is applied. Stricter (lower, or a first limit) works now; looser (higher, or none) waits.
 * A stricter limit also cancels a waiting looser one.
 */
export function planLimitChange(current: number | null, next: number | null): "now" | "later" | "same" {
  if (current === next) return "same";
  if (next === null) return "later";
  if (current === null || next < current) return "now";
  return "later";
}

/** Pure: whether a wallet may stake `amount` now, given its settings and what it staked today. */
export function stakeAllowed(settings: PlaySettings, stakedToday: number | null, amount = 0): { ok: true; remaining: number | null } | { ok: false; reason: "cool-off" | "excluded" | "limit"; until?: string; remaining?: number } {
  if (settings.excludedUntil) return { ok: false, reason: "excluded", until: settings.excludedUntil };
  if (settings.coolOffUntil) return { ok: false, reason: "cool-off", until: settings.coolOffUntil };
  if (settings.dailyLimit === null) return { ok: true, remaining: null };
  const remaining = Math.max(0, settings.dailyLimit - (stakedToday ?? 0));
  if (remaining <= 0 || amount > remaining) return { ok: false, reason: "limit", remaining };
  return { ok: true, remaining };
}

/** Pure: the start of today in Lagos (UTC+1), as a UTC timestamp. */
export function lagosDayStart(now: number): number {
  const lagos = now + 3_600_000;
  return lagos - (lagos % 86_400_000) - 3_600_000;
}

async function readRow(wallet: string): Promise<Row | undefined> {
  await initializeResponsiblePlayStore();
  const result = await database.query<Row>(
    `SELECT daily_limit::text, pending_limit::text, pending_limit_set, pending_from, cool_off_until, excluded_until
       FROM responsible_play WHERE network = $1 AND wallet = lower($2)`,
    [NETWORK.name, wallet],
  );
  return result.rows[0];
}

export async function getPlaySettings(wallet: string, now = Date.now()): Promise<PlaySettings> {
  return effectiveSettings(await readRow(wallet), now);
}

/** What the wallet staked on markets since the start of today (Lagos), in whole units; null when the indexer is off. */
export async function stakedToday(wallet: string, decimals: number | null, now = Date.now()): Promise<number | null> {
  const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim().toLowerCase();
  if (!manager || decimals === null) return null;
  try {
    const result = await database.query<{ total: string }>(
      `SELECT COALESCE(SUM(gross_amount), 0)::text AS total FROM onchain_stats_events
        WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND wallet_address = lower($3) AND block_timestamp >= $4`,
      [NETWORK.chainId, manager, wallet, new Date(lagosDayStart(now))],
    );
    return Number(BigInt(result.rows[0]?.total.split(".")[0] ?? "0")) / 10 ** decimals;
  } catch {
    return null;
  }
}

export async function setDailyLimit(wallet: string, next: number | null, now = Date.now()): Promise<{ applied: "now" | "later" | "same"; settings: PlaySettings }> {
  const current = await getPlaySettings(wallet, now);
  const applied = planLimitChange(current.dailyLimit, next);
  if (applied === "now") {
    await database.query(
      `INSERT INTO responsible_play (network, wallet, daily_limit) VALUES ($1, lower($2), $3)
       ON CONFLICT (network, wallet) DO UPDATE SET daily_limit = $3, pending_limit = NULL, pending_limit_set = FALSE, pending_from = NULL, updated_at = NOW()`,
      [NETWORK.name, wallet, next],
    );
  } else if (applied === "later") {
    // Keep today's limit as it stands (including a waiting raise that has already come into force).
    await database.query(
      `INSERT INTO responsible_play (network, wallet, daily_limit, pending_limit, pending_limit_set, pending_from) VALUES ($1, lower($2), $3, $4, TRUE, $5)
       ON CONFLICT (network, wallet) DO UPDATE SET daily_limit = $3, pending_limit = $4, pending_limit_set = TRUE, pending_from = $5, updated_at = NOW()`,
      [NETWORK.name, wallet, current.dailyLimit, next, new Date(now + LIMIT_RAISE_DELAY_MS)],
    );
  }
  return { applied, settings: await getPlaySettings(wallet, now) };
}

/** Starts a break. A break never shortens one already running. */
export async function startBreak(wallet: string, kind: "cool-off" | "exclusion", days: number, now = Date.now()): Promise<PlaySettings> {
  const allowed: readonly number[] = kind === "cool-off" ? COOL_OFF_DAYS : EXCLUSION_DAYS;
  if (!allowed.includes(days)) throw new Error("Choose one of the offered lengths.");
  const until = new Date(now + days * 86_400_000);
  const column = kind === "cool-off" ? "cool_off_until" : "excluded_until";
  await initializeResponsiblePlayStore();
  await database.query(
    `INSERT INTO responsible_play (network, wallet, ${column}) VALUES ($1, lower($2), $3)
     ON CONFLICT (network, wallet) DO UPDATE SET ${column} = GREATEST(COALESCE(responsible_play.${column}, $3), $3), updated_at = NOW()`,
    [NETWORK.name, wallet, until],
  );
  return getPlaySettings(wallet, now);
}

/** Countries the site is not offered in (BLOCKED_COUNTRIES, ISO 3166 two-letter codes, comma-separated). */
export function blockedCountries(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env.BLOCKED_COUNTRIES ?? "").split(",").map((value) => value.trim().toUpperCase()).filter((value) => /^[A-Z]{2}$/.test(value)));
}

/** Pure: whether a visitor's country (from Cloudflare's CF-IPCountry header) is blocked. Unknown countries are not. */
export function countryBlocked(country: string | undefined, blocked: Set<string>): boolean {
  const code = (country ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && blocked.has(code);
}

/**
 * Pure: whether a visitor is turned away. A listed country always is. A visitor whose country is unknown (no header,
 * Cloudflare's XX, or T1 for Tor) is turned away only when GEO_BLOCK_UNKNOWN_COUNTRY=true; the default lets them in.
 */
export function visitorBlocked(country: string | null | undefined, blocked: Set<string>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (countryBlocked(country ?? undefined, blocked)) return true;
  const code = (country ?? "").trim().toUpperCase();
  const unknown = !/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1";
  return unknown && env.GEO_BLOCK_UNKNOWN_COUNTRY?.trim().toLowerCase() === "true";
}

/**
 * Pure: what to answer when a wallet has a daily limit but today's stakes can't be counted (stake history unavailable).
 * The default lets the stake through; RESPONSIBLE_PLAY_FAIL_CLOSED=true refuses it until the count is available.
 */
export function failClosedWithoutHistory(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RESPONSIBLE_PLAY_FAIL_CLOSED?.trim().toLowerCase() === "true";
}
