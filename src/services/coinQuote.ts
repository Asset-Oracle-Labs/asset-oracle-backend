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
  const match = /^market_data\.(?:current_price|average_price_24h|market_cap|total_volume|circulating_supply)\.([a-z0-9-]{2,12})$/i.exec(trimmed);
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

export type CoinMetricKind = "price" | "market_cap" | "total_volume" | "supply";

/**
 * Which CoinGecko figure a metric reads: the price (also for the 24-hour average price, whose markets are set from
 * the current price), the market capitalisation, the 24-hour volume, or the coin supply.
 */
export function coinMetricKind(metric: string): CoinMetricKind {
  const match = /^market_data\.(current_price|average_price_24h|market_cap|total_volume|circulating_supply)\./i.exec(metric.trim());
  const kind = match?.[1]?.toLowerCase();
  if (kind === "market_cap") return "market_cap";
  if (kind === "total_volume") return "total_volume";
  if (kind === "circulating_supply") return "supply";
  return "price";
}

/**
 * Coins in circulation, worked out as market cap / price from one data point and kept to 6 significant figures, so
 * the value is the same whichever CoinGecko endpoint it came from (a real mint or burn moves it; rounding does not).
 */
export function supplyFromMarketCap(marketCap: number, price: number): number | null {
  if (!Number.isFinite(marketCap) || !Number.isFinite(price) || marketCap <= 0 || price <= 0) return null;
  return Number((marketCap / price).toPrecision(6));
}
