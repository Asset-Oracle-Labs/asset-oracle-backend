import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

/**
 * Who is asking: the visitor's country and IP address, for country blocking, rate limits and referral fingerprints.
 *
 * Cloudflare adds CF-IPCountry and CF-Connecting-IP to requests it forwards, but anyone who can reach the Render
 * address directly can send those headers too. Set CF_ORIGIN_SECRET to a long random value and have Cloudflare add it
 * to every forwarded request as the X-Origin-Secret header (a Cloudflare request-header Transform Rule). The backend
 * then trusts Cloudflare's headers only on requests that carry it. Without CF_ORIGIN_SECRET the headers are trusted as
 * before, so nothing changes until it is set.
 */
type RequestLike = {
  header(name: string): string | undefined;
  ip?: string;
  socket?: { remoteAddress?: string };
};

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Whether this request's Cloudflare headers can be believed. */
export function cloudflareTrusted(req: RequestLike, env: NodeJS.ProcessEnv = process.env): boolean {
  const secret = env.CF_ORIGIN_SECRET?.trim();
  if (!secret) return true;
  const given = req.header("x-origin-secret")?.trim() ?? "";
  return timingSafeEqual(digest(given), digest(secret));
}

/** The visitor's two-letter country from Cloudflare, or null when unknown or not from Cloudflare. */
export function visitorCountry(req: RequestLike, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!cloudflareTrusted(req, env)) return null;
  return req.header("cf-ipcountry")?.trim().toUpperCase() || null;
}

/**
 * The visitor's IP address. CF-Connecting-IP is used only when CF_ORIGIN_SECRET is set and the request carries it,
 * because without that check anyone could pick their own IP address; otherwise Express's req.ip (see TRUST_PROXY).
 */
export function clientIp(req: RequestLike, env: NodeJS.ProcessEnv = process.env): string {
  if (env.CF_ORIGIN_SECRET?.trim() && cloudflareTrusted(req, env)) {
    const forwarded = req.header("cf-connecting-ip")?.trim();
    if (forwarded && isIP(forwarded)) return forwarded;
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

/**
 * Express "trust proxy" setting: how many proxies sit in front of the app (TRUST_PROXY, a whole number), or a
 * comma-separated list of proxy addresses or ranges. Defaults to 1, Render's own proxy.
 */
export function trustProxySetting(env: NodeJS.ProcessEnv = process.env): number | string[] {
  const raw = env.TRUST_PROXY?.trim();
  if (!raw) return 1;
  if (/^\d{1,2}$/.test(raw)) return Number(raw);
  const list = raw.split(",").map((value) => value.trim()).filter(Boolean);
  return list.length > 0 ? list : 1;
}
