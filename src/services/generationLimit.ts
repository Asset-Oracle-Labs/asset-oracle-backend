/**
 * Optional daily limit on generated markets (MARKET_GENERATION_DAILY_LIMIT, e.g. 20). Unset or 0: no limit.
 *
 * The limit is shared evenly between the five categories (20 → 4 each), so one busy category (crypto has 36 templates)
 * can never use up the day. A category that produces fewer markets leaves its slots unused. The day is the Lagos day
 * (UTC+1), matching the generator's 06:00–08:30 Lagos run times. Markets already generated are never removed.
 */
export const GENERATION_CATEGORY_COUNT = 5;

export function dailyGenerationLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const value = Math.floor(Number(env.MARKET_GENERATION_DAILY_LIMIT));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Each category's share of the daily limit, at least 1. */
export function perCategoryDailyLimit(limit: number, categories: number = GENERATION_CATEGORY_COUNT): number {
  return Math.max(1, Math.ceil(limit / Math.max(1, categories)));
}

/** SQL for "created today, Lagos time" on market_generation_candidates.created_at. */
export const CREATED_TODAY_LAGOS_SQL =
  "created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')";
