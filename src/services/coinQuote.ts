/**
 * The currency a CoinGecko price is quoted in. The target of a price-relative market must be worked out in the
 * same currency that the market is later resolved in, otherwise a naira or rand market would compare a dollar
 * price with a naira price.
 */

export function quoteCurrencyOf(query: Record<string, unknown>): string {
  const raw = typeof query.vsCurrency === "string" ? query.vsCurrency.trim().toLowerCase() : "";
  return raw || "usd";
}

/** The currency named by a CoinGecko metric such as "market_data.current_price.ngn"; null if the metric names none. */
export function metricQuoteCurrency(metric: string): string | null {
  const trimmed = metric.trim();
  const match = /^market_data\.(?:current_price|market_cap|total_volume)\.([a-z0-9-]{2,12})$/i.exec(trimmed);
  if (match) return match[1]!.toLowerCase();
  if (trimmed === "price_usd" || trimmed === "BTC/USD") return "usd";
  return null;
}

/** Groups templates by quote currency, so one CoinGecko request is made per currency instead of one per template. */
export function groupByQuoteCurrency<T extends { query: Record<string, unknown> }>(templates: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const template of templates) {
    const currency = quoteCurrencyOf(template.query);
    groups.set(currency, [...(groups.get(currency) ?? []), template]);
  }
  return groups;
}

export type CoinMetricKind = "price" | "market_cap" | "total_volume";

/** Which CoinGecko figure a metric reads: the price, the market capitalisation or the 24-hour volume. */
export function coinMetricKind(metric: string): CoinMetricKind {
  const match = /^market_data\.(current_price|market_cap|total_volume)\./i.exec(metric.trim());
  if (match?.[1]?.toLowerCase() === "market_cap") return "market_cap";
  if (match?.[1]?.toLowerCase() === "total_volume") return "total_volume";
  return "price";
}
