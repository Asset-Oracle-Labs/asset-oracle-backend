import type { RequestHandler } from "express";
import { FREE_PLAN, useApiKey } from "../services/apiKeys.js";

type Entry = { count: number; resetAt: number };
const minute = new Map<string, Entry>();

/** Requires `X-API-Key` (or `Authorization: Bearer ao_...`), then applies a per-key minute limit and the daily allowance. */
export const requireApiKey: RequestHandler = async (req, res, next) => {
  try {
    const bearer = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const key = (req.header("x-api-key") ?? bearer).trim();
    if (!key) return res.status(401).json({ error: "Missing API key. Send it as the X-API-Key header.", code: "NO_KEY" });

    const now = Date.now();
    const m = minute.get(key);
    const e = !m || m.resetAt <= now ? { count: 0, resetAt: now + 60_000 } : m;
    e.count += 1;
    minute.set(key, e);
    if (minute.size > 5000) for (const [k, v] of minute) if (v.resetAt <= now) minute.delete(k);
    if (e.count > FREE_PLAN.perMinute) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((e.resetAt - now) / 1000))));
      return res.status(429).json({ error: `Limit is ${FREE_PLAN.perMinute} requests a minute.`, code: "RATE_LIMITED" });
    }

    const r = await useApiKey(key);
    if (!r.ok) {
      return r.reason === "limit"
        ? res.status(429).json({ error: `Daily limit of ${FREE_PLAN.dailyLimit} requests reached. It resets at midnight UTC.`, code: "DAILY_LIMIT" })
        : res.status(401).json({ error: "This API key is not valid or was revoked.", code: "BAD_KEY" });
    }
    res.setHeader("X-RateLimit-Daily-Limit", String(r.limit));
    res.setHeader("X-RateLimit-Daily-Remaining", String(Math.max(0, r.limit - r.used)));
    return next();
  } catch (error) {
    return next(error);
  }
};
