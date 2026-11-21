import type { RequestHandler } from "express";
import { FREE_PLAN, useApiKey } from "../services/apiKeys.js";
import { API_PLANS } from "../services/apiPlans.js";

type Entry = { count: number; resetAt: number };
const MAX_PER_MINUTE = Math.max(...Object.values(API_PLANS).map((plan) => plan.perMinute));

function tooFast(res: Parameters<RequestHandler>[1], waitMs: number, limit: number) {
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(waitMs / 1000))));
  return res.status(429).json({ error: `Limit is ${limit} requests a minute on your plan.`, code: "RATE_LIMITED" });
}
const minute = new Map<string, Entry>();

/** Requires `X-API-Key` (or `Authorization: Bearer ao_...`), then applies a per-key minute limit and the daily allowance. */
export const requireApiKey: RequestHandler = async (req, res, next) => {
  try {
    const bearer = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const key = (req.header("x-api-key") ?? bearer).trim();
    if (!key) return res.status(401).json({ error: "Missing API key. Send it as the X-API-Key header.", code: "NO_KEY" });

    // A burst guard before the database (the highest plan's minute limit), then the key's own plan limits.
    const now = Date.now();
    const m = minute.get(key);
    const e = !m || m.resetAt <= now ? { count: 0, resetAt: now + 60_000 } : m;
    e.count += 1;
    minute.set(key, e);
    if (minute.size > 5000) for (const [k, v] of minute) if (v.resetAt <= now) minute.delete(k);
    if (e.count > MAX_PER_MINUTE) return tooFast(res, e.resetAt - now, MAX_PER_MINUTE);

    const r = await useApiKey(key);
    if (!r.ok) {
      const plan = r.plan ?? FREE_PLAN;
      return r.reason === "limit"
        ? res.status(429).json({ error: `Daily limit of ${plan.dailyLimit} requests on the ${plan.label} plan reached. It resets at midnight UTC.`, code: "DAILY_LIMIT" })
        : res.status(401).json({ error: "This API key is not valid or was revoked.", code: "BAD_KEY" });
    }
    if (e.count > r.plan.perMinute) return tooFast(res, e.resetAt - now, r.plan.perMinute);
    res.setHeader("X-API-Plan", r.plan.name);
    res.setHeader("X-RateLimit-Daily-Limit", String(r.limit));
    res.setHeader("X-RateLimit-Daily-Remaining", String(Math.max(0, r.limit - r.used)));
    // Routes that act for the key's owner (Verify) look the wallet up from this ID.
    res.locals.apiKeyId = r.keyId;
    return next();
  } catch (error) {
    return next(error);
  }
};
