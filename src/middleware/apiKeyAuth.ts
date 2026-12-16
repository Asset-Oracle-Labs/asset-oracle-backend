import type { RequestHandler } from "express";
import { FREE_PLAN, hashApiKey, isWellFormedApiKey, useApiKey } from "../services/apiKeys.js";
import { API_PLANS } from "../services/apiPlans.js";

type Entry = { count: number; resetAt: number };
const MAX_PER_MINUTE = Math.max(...Object.values(API_PLANS).map((plan) => plan.perMinute));
const MAX_TRACKED_KEYS = 5000;
export const API_DOCS_URL = "https://docs.assetoracleapp.xyz/developers/api-reference";

/** Every error from the key check has the same shape: { error, code, docs }. */
function fail(res: Parameters<RequestHandler>[1], status: number, code: string, error: string) {
  return res.status(status).json({ error, code, docs: API_DOCS_URL });
}

function tooFast(res: Parameters<RequestHandler>[1], waitMs: number, limit: number) {
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(waitMs / 1000))));
  return fail(res, 429, "RATE_LIMITED", `Limit is ${limit} requests a minute on your plan.`);
}

/** Per-key minute counters, keyed by the key's hash (the key itself is never kept in memory longer than the request). */
const minute = new Map<string, Entry>();

/**
 * Requires `X-API-Key` (or `Authorization: Bearer ao_...`). A malformed key is refused before any memory or database
 * work. Then the per-minute limit is applied before the daily allowance is counted, so a request refused for going too
 * fast does not use up the day. Headers: X-API-Plan, RateLimit-Limit/-Remaining/-Reset (minute) and
 * X-RateLimit-Daily-Limit/-Remaining (UTC day).
 */
export const requireApiKey: RequestHandler = async (req, res, next) => {
  try {
    const bearer = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const key = (req.header("x-api-key") ?? bearer).trim();
    if (!key) return fail(res, 401, "NO_KEY", "Missing API key. Send it as the X-API-Key header.");
    if (!isWellFormedApiKey(key)) return fail(res, 401, "BAD_KEY", "This API key is not valid or was revoked.");

    const now = Date.now();
    const id = hashApiKey(key);
    const current = minute.get(id);
    const entry = !current || current.resetAt <= now ? { count: 0, resetAt: now + 60_000 } : current;
    if (entry.count >= MAX_PER_MINUTE) return tooFast(res, entry.resetAt - now, MAX_PER_MINUTE);

    const result = await useApiKey(key, { minuteCount: entry.count });
    if (!result.ok) {
      if (result.reason === "minute") return tooFast(res, entry.resetAt - now, result.plan.perMinute);
      const plan = result.plan ?? FREE_PLAN;
      return result.reason === "limit"
        ? fail(res, 429, "DAILY_LIMIT", `Daily limit of ${plan.dailyLimit} requests on the ${plan.label} plan reached. It resets at midnight UTC.`)
        : fail(res, 401, "BAD_KEY", "This API key is not valid or was revoked.");
    }
    entry.count += 1;
    minute.set(id, entry);
    if (minute.size > MAX_TRACKED_KEYS) for (const [k, v] of minute) if (v.resetAt <= now) minute.delete(k);

    res.setHeader("X-API-Plan", result.plan.name);
    res.setHeader("RateLimit-Limit", String(result.plan.perMinute));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, result.plan.perMinute - entry.count)));
    res.setHeader("RateLimit-Reset", String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
    res.setHeader("X-RateLimit-Daily-Limit", String(result.limit));
    res.setHeader("X-RateLimit-Daily-Remaining", String(Math.max(0, result.limit - result.used)));
    // Routes that act for the key's owner (Verify, /v1/me) look the wallet up from this ID.
    res.locals.apiKeyId = result.keyId;
    res.locals.apiUsage = { plan: result.plan, usedToday: result.used, dailyLimit: result.limit, usedThisMinute: entry.count };
    return next();
  } catch (error) {
    return next(error);
  }
};
