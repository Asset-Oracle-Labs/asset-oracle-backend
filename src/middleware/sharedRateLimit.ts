import type { Request, RequestHandler } from "express";
import { clientIp } from "../services/clientOrigin.js";

type Queryable = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

/**
 * A rate limit shared by every backend instance, kept in PostgreSQL.
 *
 * The in-memory limiter (rateLimit.ts) counts per process, so two instances would each allow the
 * full limit. This one is used only on the few sensitive routes (wallet sign-in, payments, API
 * keys), so it adds one small database write per request there and nothing elsewhere. Mount it
 * after the in-memory limiter, which turns floods away before they reach the database.
 *
 * If the database is unreachable the request is allowed (the in-memory limit still applies), so a
 * database hiccup never locks people out.
 */
export function createSharedRateLimiter(options: {
  name: string;
  windowMs: number;
  max: number;
  message?: string;
  db: Queryable;
}): RequestHandler {
  const message = options.message ?? "Too many requests. Please try again later.";
  let ready: Promise<void> | null = null;
  const ensureTable = () => {
    ready ??= options.db.query(`
      CREATE TABLE IF NOT EXISTS rate_limit_windows (
        bucket TEXT PRIMARY KEY,
        window_start TIMESTAMPTZ NOT NULL,
        hits INTEGER NOT NULL
      )`).then(() => undefined).catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  };

  return async (req: Request, res, next) => {
    const ip = clientIp(req);
    const bucket = `${options.name}:${ip}`;
    try {
      await ensureTable();
      const result = await options.db.query(
        `INSERT INTO rate_limit_windows (bucket, window_start, hits) VALUES ($1, NOW(), 1)
         ON CONFLICT (bucket) DO UPDATE SET
           hits = CASE WHEN rate_limit_windows.window_start <= NOW() - ($2 * INTERVAL '1 millisecond')
                       THEN 1 ELSE rate_limit_windows.hits + 1 END,
           window_start = CASE WHEN rate_limit_windows.window_start <= NOW() - ($2 * INTERVAL '1 millisecond')
                       THEN NOW() ELSE rate_limit_windows.window_start END
         RETURNING hits, window_start`,
        [bucket, options.windowMs],
      );
      const hits = Number(result.rows[0]?.hits ?? 0);
      const windowStart = new Date(String(result.rows[0]?.window_start ?? Date.now())).getTime();
      const resetAt = windowStart + options.windowMs;
      // Old buckets are removed now and then, never on every request.
      if (Math.random() < 0.01) {
        void options.db.query("DELETE FROM rate_limit_windows WHERE window_start < NOW() - INTERVAL '1 day'").catch(() => undefined);
      }
      if (hits > options.max) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
        res.status(429).json({ error: message, code: "RATE_LIMITED" });
        return;
      }
    } catch (error) {
      console.warn(`Shared rate limit "${options.name}" unavailable; allowing the request:`, error instanceof Error ? error.message : "unknown error");
    }
    next();
  };
}
