/**
 * Deep audit D4: price markets settle on two sources that must agree. One wrong or bought reading from a single
 * source must not become a final result. These rules are pure so they can be tested.
 */

/** The two readings may differ by at most this share of the first (1%, the same as currency markets). */
export const PRICE_SOURCES_MAX_GAP = 0.01;

export type Comparison = "ABOVE" | "AT_LEAST" | "BELOW" | "EQUALS";

/** CoinGecko metrics that are a USD price at one moment (averages and other figures have no second source yet). */
export function isPointUsdPrice(metric: string, vsCurrency: string | undefined): boolean {
  const currency = (vsCurrency ?? "usd").trim().toLowerCase();
  if (currency !== "usd") return false;
  const name = metric.trim();
  return name === "BTC/USD" || name === "price_usd" || name === "market_data.current_price.usd";
}

function passes(value: number, comparison: Comparison, target: number): boolean {
  if (comparison === "ABOVE") return value > target;
  if (comparison === "AT_LEAST") return value >= target;
  if (comparison === "BELOW") return value < target;
  return value === target;
}

/**
 * Pure: do two price readings agree? They agree when they are within 1% of each other AND give the same answer to
 * the market's question; a gap that straddles the target is a disagreement however small.
 */
export function pricesAgree(primary: number, second: number, rule: { comparison: Comparison; targetValue: number }, maxGap = PRICE_SOURCES_MAX_GAP): { agree: boolean; reason?: string } {
  if (!Number.isFinite(primary) || !Number.isFinite(second) || primary <= 0 || second <= 0) return { agree: false, reason: "a reading is missing or not a positive number" };
  const gap = Math.abs(primary - second) / primary;
  if (gap > maxGap) return { agree: false, reason: `they differ by ${(gap * 100).toFixed(2)}%, more than ${(maxGap * 100).toFixed(0)}%` };
  if (passes(primary, rule.comparison, rule.targetValue) !== passes(second, rule.comparison, rule.targetValue)) {
    return { agree: false, reason: `they fall on different sides of the target ${rule.targetValue}` };
  }
  return { agree: true };
}
