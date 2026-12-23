import { createHmac, randomBytes } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { clientIp } from "./clientOrigin.js";
import { adminCard } from "./adminMessages.js";
import { notifyOnce } from "./telegramNotifier.js";

/**
 * Blocked scans and attacks on this backend, counted for the owner's Security page (owner, 23 Dec 2026). The API
 * already turns these away; this only counts them. Four kinds:
 *
 *   unknown_path   a request for a path that doesn't exist here. `probe` marks the ones that are a scanner's usual
 *                  targets (/.env, /wp-admin, /.git and the like), which no real visitor asks for.
 *   rate_limited   a request refused because the same address sent too many (HTTP 429).
 *   owner_denied   an owner or admin route refused for a missing or expired sign-in, or a wallet that isn't the owner.
 *   bad_signature  a wallet sign-in whose signature didn't check out.
 *
 * Addresses are never stored: each is replaced by a keyed hash (SECURITY_EVENTS_IP_SALT, else IP_FINGERPRINT_SECRET,
 * else a random key for this process), so repeat visits can be counted without keeping who they came from. Counts are
 * kept by the hour for 30 days in `security_events_hourly`. Only the backend is counted: the site itself is a static
 * site (Render on testnet, Cloudflare on mainnet), which keeps its own logs.
 */

export const SECURITY_EVENT_KINDS = ["unknown_path", "rate_limited", "owner_denied", "bad_signature"] as const;
export type SecurityEventKind = typeof SECURITY_EVENT_KINDS[number];

const PROBE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.(env|git|svn|hg|aws|ssh|docker|npmrc|htaccess|htpasswd|ds_store|vscode|idea)(\/|$|\.|_)/i,
  /(^|\/)wp-(admin|login|content|includes|json|config)/i,
  /(^|\/)xmlrpc\.php$/i,
  /\.(php|asp|aspx|jsp|cgi|pl|sh|bak|sql|old|swp|ini|log|tar|gz|zip|7z|rar)$/i,
  /(^|\/)(phpmyadmin|pma|myadmin|adminer|mysql|cgi-bin|vendor\/phpunit|actuator|server-status|server-info|solr|jenkins|manager\/html|console|boaform|owa|autodiscover|ecp|remote\/login|hnap1|setup\.cgi|shell|cmd)(\/|$)/i,
  /(^|\/)(config|credentials|secrets?|backup|dump|database|db)\.(json|ya?ml|xml|txt|js)$/i,
  /(^|\/)(id_rsa|id_dsa|\.bash_history|web\.config|composer\.(json|lock)|package-lock\.json|docker-compose\.ya?ml)$/i,
  /\.\.(\/|%2f)/i,
  /%00|<script|\$\{jndi:/i,
];

/** Pure: true for a path that only a scanner asks for. */
export function isProbePath(path: string): boolean {
  return PROBE_PATTERNS.some((pattern) => pattern.test(path));
}

/** Pure: a path as stored: no query, at most 80 characters, and unknown deep paths cut to their first two parts. */
export function storedPath(rawPath: string, probe: boolean): string {
  let path = rawPath.split("?")[0] || "/";
  if (!probe) path = `/${path.split("/").filter(Boolean).slice(0, 2).join("/")}`;
  return path.length > 80 ? `${path.slice(0, 79)}…` : path;
}

let processKey: string | undefined;
function ipKey(env: NodeJS.ProcessEnv): string {
  const configured = env.SECURITY_EVENTS_IP_SALT?.trim() || env.IP_FINGERPRINT_SECRET?.trim();
  if (configured) return configured;
  processKey ??= randomBytes(32).toString("hex");
  return processKey;
}

/** A keyed hash of an address (16 hex characters). The address itself is never kept. */
export function hashIp(ip: string, env: NodeJS.ProcessEnv = process.env): string {
  return createHmac("sha256", ipKey(env)).update(ip).digest("hex").slice(0, 16);
}

/** Pure: the kind of a finished request worth counting, or null. `unmatched` is set by the last 404 handler. */
export function classifyResponse(input: { status: number; path: string; unmatched: boolean }): SecurityEventKind | null {
  const { status, path } = input;
  if (status === 404 && input.unmatched) return "unknown_path";
  if (status === 429) return "rate_limited";
  if ((status === 401 || status === 403) && /(^|\/)(admin|owner)(\/|$)/i.test(path)) return "owner_denied";
  if (status === 401 && /\/auth\/(session|verify)$/i.test(path)) return "bad_signature";
  return null;
}

type Bucket = { hour: string; kind: SecurityEventKind; path: string; probe: boolean; ipHash: string; count: number };

const MAX_BUFFERED = 5_000;
const buffer = new Map<string, Bucket>();
let dropped = 0;

/** Pure: the start of the UTC hour, as an ISO string. */
export function hourOf(nowMs: number): string {
  return new Date(Math.floor(nowMs / 3_600_000) * 3_600_000).toISOString();
}

/** Count one event in memory; `flushSecurityEvents` writes the counts. Never throws. */
export function recordSecurityEvent(kind: SecurityEventKind, rawPath: string, ip: string, nowMs = Date.now()): void {
  try {
    const probe = kind === "unknown_path" && isProbePath(rawPath);
    const path = storedPath(rawPath, probe);
    const ipHash = hashIp(ip);
    const hour = hourOf(nowMs);
    const key = `${hour}|${kind}|${path}|${ipHash}`;
    const bucket = buffer.get(key);
    if (bucket) bucket.count += 1;
    else if (buffer.size < MAX_BUFFERED) buffer.set(key, { hour, kind, path, probe, ipHash, count: 1 });
    else dropped += 1;
  } catch { /* counting must never break a request */ }
}

/** Express middleware, mounted first: counts finished requests of the four kinds. */
export function securityEventTap(req: Request, res: Response, next: NextFunction): void {
  res.on("finish", () => {
    const kind = classifyResponse({ status: res.statusCode, path: req.originalUrl.split("?")[0], unmatched: res.locals.unmatchedRoute === true });
    if (kind) recordSecurityEvent(kind, req.originalUrl, clientIp(req));
  });
  next();
}

/** The last handler before the error handler: a 404 for a path no route knows, marked so the tap counts it. */
export function unknownPathHandler(_req: Request, res: Response): void {
  res.locals.unmatchedRoute = true;
  res.status(404).json({ error: "Endpoint not found" });
}

export async function initializeSecurityEventStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS security_events_hourly (
      hour TIMESTAMPTZ NOT NULL,
      kind TEXT NOT NULL,
      path TEXT NOT NULL,
      probe BOOLEAN NOT NULL DEFAULT FALSE,
      ip_hash TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (hour, kind, path, ip_hash)
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS security_events_hourly_hour_idx ON security_events_hourly (hour DESC)");
}

/** Write the counts held in memory, and drop anything older than 30 days. Never throws. */
export async function flushSecurityEvents(): Promise<void> {
  if (buffer.size === 0 && dropped === 0) return;
  const rows = [...buffer.values()];
  buffer.clear();
  if (dropped > 0) {
    rows.push({ hour: hourOf(Date.now()), kind: "unknown_path", path: "(more than the counter could hold)", probe: false, ipHash: "-", count: dropped });
    dropped = 0;
  }
  try {
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      const values: unknown[] = [];
      const placeholders = chunk.map((row, j) => {
        values.push(row.hour, row.kind, row.path, row.probe, row.ipHash, row.count);
        const b = j * 6;
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6})`;
      });
      await database.query(
        `INSERT INTO security_events_hourly (hour, kind, path, probe, ip_hash, count) VALUES ${placeholders.join(", ")}
         ON CONFLICT (hour, kind, path, ip_hash) DO UPDATE SET count = security_events_hourly.count + EXCLUDED.count`,
        values,
      );
    }
    await database.query("DELETE FROM security_events_hourly WHERE hour < NOW() - INTERVAL '30 days'");
  } catch (error) {
    console.warn("Could not save the security event counts:", error instanceof Error ? error.message.slice(0, 120) : "unknown error");
  }
}

export type SecurityEventSummary = {
  generatedAt: string;
  counted: "backend";
  last24h: { total: number; probes: number; addresses: number; byKind: Record<SecurityEventKind, number> };
  last7d: { total: number; probes: number; addresses: number; byKind: Record<SecurityEventKind, number> };
  hourly: { hour: string; count: number }[];
  topPaths: { path: string; kind: SecurityEventKind; probe: boolean; count: number }[];
  busiestAddresses: { address: string; count: number }[];
};

const emptyKinds = (): Record<SecurityEventKind, number> => ({ unknown_path: 0, rate_limited: 0, owner_denied: 0, bad_signature: 0 });

/** Pure: totals for a window from grouped rows. */
export function windowTotals(rows: readonly { kind: string; probe: boolean; count: number }[], addresses: number) {
  const byKind = emptyKinds();
  let total = 0;
  let probes = 0;
  for (const row of rows) {
    if (!(SECURITY_EVENT_KINDS as readonly string[]).includes(row.kind)) continue;
    byKind[row.kind as SecurityEventKind] += row.count;
    total += row.count;
    if (row.probe) probes += row.count;
  }
  return { total, probes, addresses, byKind };
}

/** The owner's Security page summary: 24-hour and 7-day counts, the last 24 hours by the hour, and the top paths. */
export async function getSecurityEventSummary(nowMs = Date.now()): Promise<SecurityEventSummary> {
  await flushSecurityEvents();
  const since = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString();
  const grouped = async (hours: number) => {
    const rows = await database.query<{ kind: string; probe: boolean; count: string }>(
      "SELECT kind, probe, SUM(count)::text AS count FROM security_events_hourly WHERE hour >= $1 GROUP BY kind, probe",
      [since(hours)],
    );
    const addresses = await database.query<{ n: string }>(
      "SELECT COUNT(DISTINCT ip_hash)::text AS n FROM security_events_hourly WHERE hour >= $1 AND ip_hash <> '-'",
      [since(hours)],
    );
    return windowTotals(rows.rows.map((row) => ({ ...row, count: Number(row.count) })), Number(addresses.rows[0]?.n ?? 0));
  };
  const [last24h, last7d] = [await grouped(24), await grouped(24 * 7)];
  const hourlyRows = await database.query<{ hour: Date; count: string }>(
    "SELECT hour, SUM(count)::text AS count FROM security_events_hourly WHERE hour >= $1 GROUP BY hour ORDER BY hour",
    [since(24)],
  );
  const pathRows = await database.query<{ path: string; kind: string; probe: boolean; count: string }>(
    `SELECT path, kind, probe, SUM(count)::text AS count FROM security_events_hourly WHERE hour >= $1
     GROUP BY path, kind, probe ORDER BY SUM(count) DESC LIMIT 10`,
    [since(24 * 7)],
  );
  const addressRows = await database.query<{ ip_hash: string; count: string }>(
    `SELECT ip_hash, SUM(count)::text AS count FROM security_events_hourly WHERE hour >= $1 AND ip_hash <> '-'
     GROUP BY ip_hash ORDER BY SUM(count) DESC LIMIT 5`,
    [since(24)],
  );
  return {
    generatedAt: new Date(nowMs).toISOString(),
    counted: "backend",
    last24h,
    last7d,
    hourly: hourlyRows.rows.map((row) => ({ hour: new Date(row.hour).toISOString(), count: Number(row.count) })),
    topPaths: pathRows.rows.map((row) => ({ path: row.path, kind: row.kind as SecurityEventKind, probe: row.probe, count: Number(row.count) })),
    // Shown as "address 1a2b…", never the address itself.
    busiestAddresses: addressRows.rows.map((row) => ({ address: row.ip_hash.slice(0, 8), count: Number(row.count) })),
  };
}

/** Alert when the last full hour has at least this many events and five times the hourly average before it. */
export const SPIKE_MIN_EVENTS = 200;
export const SPIKE_FACTOR = 5;

/** Pure: whether the last hour is a jump worth an alert, given the 24 hours before it. */
export function isSpike(lastHour: number, previous24h: number): boolean {
  const average = previous24h / 24;
  return lastHour >= SPIKE_MIN_EVENTS && lastHour >= SPIKE_FACTOR * Math.max(average, 1);
}

/** Tell the admin group once per hour when the last full hour jumped. Never throws. */
export async function checkSecurityEventSpike(nowMs = Date.now()): Promise<void> {
  try {
    await flushSecurityEvents();
    const lastHourStart = Math.floor(nowMs / 3_600_000) * 3_600_000 - 3_600_000;
    const at = (ms: number) => new Date(ms).toISOString();
    const sum = async (from: number, to: number) => {
      const result = await database.query<{ n: string | null }>(
        "SELECT SUM(count)::text AS n FROM security_events_hourly WHERE hour >= $1 AND hour < $2",
        [at(from), at(to)],
      );
      return Number(result.rows[0]?.n ?? 0);
    };
    const lastHour = await sum(lastHourStart, lastHourStart + 3_600_000);
    const previous = await sum(lastHourStart - 24 * 3_600_000, lastHourStart);
    if (!isSpike(lastHour, previous)) return;
    const top = await database.query<{ path: string; count: string }>(
      "SELECT path, SUM(count)::text AS count FROM security_events_hourly WHERE hour = $1 GROUP BY path ORDER BY SUM(count) DESC LIMIT 3",
      [at(lastHourStart)],
    );
    const when = at(lastHourStart).slice(11, 16);
    await notifyOnce(
      `security-events-spike:${NETWORK.name}:${at(lastHourStart)}`,
      adminCard({
        icon: "🛡️", title: `Blocked requests jumped on the ${NETWORK.name} backend`,
        lines: [`${lastHour.toLocaleString("en-US")} blocked in the hour from ${when} UTC, against about ${Math.round(previous / 24).toLocaleString("en-US")} an hour before.`],
        facts: top.rows.map((row) => [row.path, Number(row.count).toLocaleString("en-US")] as [string, string]),
        action: "Nothing was let through. Look at Admin, Settings, Security for the details.",
        tagOwner: false,
      }),
      "admin",
    );
  } catch (error) {
    console.warn("Could not check for a jump in blocked requests:", error instanceof Error ? error.message.slice(0, 120) : "unknown error");
  }
}
