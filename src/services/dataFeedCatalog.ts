import { NETWORK, type NetworkName } from "../config/network.js";

/**
 * Asset Oracle Data: the feeds it publishes. Each feed is one number read from a named provider with the same
 * readers, provider rules and freshness checks that settle Asset Oracle Markets and Verify. Feed IDs are part of the
 * public API: never rename one, only add new feeds (or retire one by removing it).
 */
export type DataFeedGroup = "Crypto prices" | "Stablecoins" | "Regional tokens" | "Exchange rates"
  | "RWA" | "Tokenized stocks" | "Tokenized treasuries" | "US economic releases"
  | "US rates and commodities" | "African economies (World Bank)" | "IMF outlook" | "African stocks";

export type DataFeed = {
  id: string;
  name: string;
  group: DataFeedGroup;
  /** "USD", a currency code for exchange rates, or "percent". */
  unit: string;
  sourceId: string;
  metric: string;
  query: Record<string, string>;
  /** The market category whose provider rules apply when reading it. */
  ruleCategory: "Digital Assets" | "Economics" | "RWA";
  /** For monthly releases: the value applies to a month, and observedAt is that month's first day (UTC). */
  monthly?: boolean;
  /**
   * Feeds read by their own reader, dated to the provider's own date:
   *  - "fred": the newest FRED observation with a value (a holiday's "." is skipped), dated to the day FRED gives for it
   *    (a weekly or monthly series: its week's or month's date). query.units is FRED's own transformation (for example
   *    "pc1", change from a year ago in percent); a percent change is rounded to one decimal, as officially published;
   *  - "world-bank-latest": the most recent published year (World Bank, annual), dated 1 January;
   *  - "imf-year": the IMF World Economic Outlook figure for the current year (a projection until the year's data is
   *    final), dated 1 January. Data only: IMF projections never settle a market;
   *  - "ngx-close": a Nigerian Exchange index close, dated to its trading day and read only outside trading hours.
   */
  reader?: "fred" | "world-bank-latest" | "imf-year" | "ngx-close";
  /** Published on mainnet only (its richer catalogue); testnet keeps the original set. */
  mainnetOnly?: true;
};

/**
 * Feeds read from small markets (the Regional tokens: Asset Chain tokens priced from thin pools). Their values can move a
 * lot on one trade, so every response marks them with the "thin_market" quality flag.
 */
export function isThinMarketFeed(feed: Pick<DataFeed, "group">): boolean {
  return feed.group === "Regional tokens";
}

/** Every feed, on every network. Use DATA_FEEDS for this deployment's feeds. */
export const ALL_DATA_FEEDS: readonly DataFeed[] = [
  {id: "btc-usd", name: "Bitcoin (BTC) price", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.current_price.usd", query: {"coinId": "bitcoin", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "eth-usd", name: "Ethereum (ETH) price", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.current_price.usd", query: {"coinId": "ethereum", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "bnb-usd", name: "BNB price", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.current_price.usd", query: {"coinId": "binancecoin", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "sol-usd", name: "Solana (SOL) price", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.current_price.usd", query: {"coinId": "solana", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "xrp-usd", name: "XRP price", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.current_price.usd", query: {"coinId": "ripple", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "rwa-usd", name: "Xend Finance (RWA) price", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.current_price.usd", query: {"coinId": "xend-finance", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "usdt-market-cap", name: "Tether (USDT) market cap", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "tether", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "usdt-volume-24h", name: "Tether (USDT) 24-hour trading volume", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "tether", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "usdc-market-cap", name: "USD Coin (USDC) market cap", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "usd-coin", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "usdc-volume-24h", name: "USD Coin (USDC) 24-hour trading volume", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "usd-coin", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "dai-market-cap", name: "Dai (DAI) market cap", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "dai", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "dai-volume-24h", name: "Dai (DAI) 24-hour trading volume", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "dai", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "cngn-market-cap", name: "Compliant Naira (cNGN) market cap", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "compliant-naira", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "cngn-volume-24h", name: "Compliant Naira (cNGN) 24-hour trading volume", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "compliant-naira", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "zarp-market-cap", name: "ZARP market cap", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "zarp-stablecoin", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "zarp-volume-24h", name: "ZARP 24-hour trading volume", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "zarp-stablecoin", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "kesm-market-cap", name: "Kenyan Shilling (KESm) market cap", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "celo-kenyan-shilling", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "kesm-volume-24h", name: "Kenyan Shilling (KESm) 24-hour trading volume", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "celo-kenyan-shilling", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "ghsm-market-cap", name: "Ghanaian Cedi (GHSm) market cap", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "cghs", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "ghsm-volume-24h", name: "Ghanaian Cedi (GHSm) 24-hour trading volume", group: "Stablecoins", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "cghs", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "pht-market-cap", name: "Phoenix Token (PHT) market cap", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "phoenix-token-2", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "pht-volume-24h", name: "Phoenix Token (PHT) 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "phoenix-token-2", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "wkc-market-cap", name: "WikiCat (WKC) market cap", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "wiki-cat", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "wkc-volume-24h", name: "WikiCat (WKC) 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "wiki-cat", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "ocicat-market-cap", name: "OciCat (OCICAT) market cap", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "ocicat-token", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "ocicat-volume-24h", name: "OciCat (OCICAT) 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "ocicat-token", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "war-market-cap", name: "Water Rabbit (WAR) market cap", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "water-rabbit", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "war-volume-24h", name: "Water Rabbit (WAR) 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "water-rabbit", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "gtan-market-cap", name: "Giant Token (GTAN) market cap", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "giant-token", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "gtan-volume-24h", name: "Giant Token (GTAN) 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "giant-token", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "crepe-market-cap", name: "CREPE market cap", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.market_cap.usd", query: {"coinId": "crepe-2", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "crepe-volume-24h", name: "CREPE 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "crepe-2", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "shalom-price", name: "Shalom (SHALOM) price", group: "Regional tokens", unit: "USD", sourceId: "assetclaw", metric: "price_usd", query: {"tokenAddress": "0xf20f989caf263c513f9183b4fed88f14fc04c8db", "tokenSymbol": "SHALOM"}, ruleCategory: "Digital Assets"},
  {id: "shalom-volume-24h", name: "Shalom (SHALOM) 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "assetclaw", metric: "volume_24h_usd", query: {"tokenAddress": "0xf20f989caf263c513f9183b4fed88f14fc04c8db", "tokenSymbol": "SHALOM"}, ruleCategory: "Digital Assets"},
  {id: "shalom-liquidity", name: "Shalom (SHALOM) pool liquidity", group: "Regional tokens", unit: "USD", sourceId: "assetclaw", metric: "liquidity_usd", query: {"tokenAddress": "0xf20f989caf263c513f9183b4fed88f14fc04c8db", "tokenSymbol": "SHALOM"}, ruleCategory: "Digital Assets"},
  {id: "shalom-holders", name: "Shalom (SHALOM) holders", group: "Regional tokens", unit: "holders", sourceId: "assetclaw", metric: "holders", query: {"tokenAddress": "0xf20f989caf263c513f9183b4fed88f14fc04c8db", "tokenSymbol": "SHALOM"}, ruleCategory: "Digital Assets"},
  {id: "wnt-price", name: "WNT price", group: "Regional tokens", unit: "USD", sourceId: "assetclaw", metric: "price_usd", query: {"tokenAddress": "0xec6943bb984aed25ec96986898721a7f8ab6212e", "tokenSymbol": "WNT"}, ruleCategory: "Digital Assets"},
  {id: "wnt-volume-24h", name: "WNT 24-hour trading volume", group: "Regional tokens", unit: "USD", sourceId: "assetclaw", metric: "volume_24h_usd", query: {"tokenAddress": "0xec6943bb984aed25ec96986898721a7f8ab6212e", "tokenSymbol": "WNT"}, ruleCategory: "Digital Assets"},
  {id: "wnt-liquidity", name: "WNT pool liquidity", group: "Regional tokens", unit: "USD", sourceId: "assetclaw", metric: "liquidity_usd", query: {"tokenAddress": "0xec6943bb984aed25ec96986898721a7f8ab6212e", "tokenSymbol": "WNT"}, ruleCategory: "Digital Assets"},
  {id: "wnt-holders", name: "WNT holders", group: "Regional tokens", unit: "holders", sourceId: "assetclaw", metric: "holders", query: {"tokenAddress": "0xec6943bb984aed25ec96986898721a7f8ab6212e", "tokenSymbol": "WNT"}, ruleCategory: "Digital Assets"},
  {id: "tart-usd", name: "TartSwap (TART) price", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.current_price.usd", query: {"coinId": "tartswap", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "tart-volume-24h", name: "TartSwap (TART) 24-hour trading volume", group: "Crypto prices", unit: "USD", sourceId: "coingecko", metric: "market_data.total_volume.usd", query: {"coinId": "tartswap", "vsCurrency": "usd"}, ruleCategory: "Digital Assets"},
  {id: "eur-usd", name: "EUR to USD exchange rate", group: "Exchange rates", unit: "USD", sourceId: "exchangerate", metric: "rate", query: {"base": "EUR", "quote": "USD"}, ruleCategory: "Economics"},
  {id: "gbp-usd", name: "GBP to USD exchange rate", group: "Exchange rates", unit: "USD", sourceId: "exchangerate", metric: "rate", query: {"base": "GBP", "quote": "USD"}, ruleCategory: "Economics"},
  {id: "usd-zar", name: "USD to ZAR exchange rate", group: "Exchange rates", unit: "ZAR", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "ZAR"}, ruleCategory: "Economics"},
  {id: "usd-ngn", name: "USD to NGN exchange rate", group: "Exchange rates", unit: "NGN", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "NGN"}, ruleCategory: "Economics"},
  {id: "usd-ghs", name: "USD to GHS exchange rate", group: "Exchange rates", unit: "GHS", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "GHS"}, ruleCategory: "Economics"},
  {id: "usd-kes", name: "USD to KES exchange rate", group: "Exchange rates", unit: "KES", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "KES"}, ruleCategory: "Economics"},
  {id: "usd-egp", name: "USD to EGP exchange rate", group: "Exchange rates", unit: "EGP", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "EGP"}, ruleCategory: "Economics"},
  {id: "gbp-ngn", name: "GBP to NGN exchange rate", group: "Exchange rates", unit: "NGN", sourceId: "exchangerate", metric: "rate", query: {"base": "GBP", "quote": "NGN"}, ruleCategory: "Economics"},
  {id: "ondo-finance-tvl", name: "Ondo Finance total value locked", group: "RWA", unit: "USD", sourceId: "defillama", metric: "tvl", query: {"protocol": "ondo-finance"}, ruleCategory: "RWA"},
  {id: "paxg-usd", name: "Tokenised gold (PAXG) price", group: "RWA", unit: "USD", sourceId: "defillama", metric: "price", query: {"chain": "ethereum", "tokenAddress": "0x45804880De22913dAFE09f4980848ECE6EcbAf78"}, ruleCategory: "RWA"},
  {id: "rwa-total-tvl", name: "Total value locked in tokenized real-world assets", group: "RWA", unit: "USD", sourceId: "defillama", metric: "rwa_total_tvl", query: {}, ruleCategory: "RWA"},
  {id: "tesla-tokenized-market-cap", name: "Tesla (TSLA) tokenized market cap", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_market_cap", query: {"rwaSlug": "tesla"}, ruleCategory: "RWA"},
  {id: "tesla-tokenized-volume-24h", name: "Tesla (TSLA) tokenized 24-hour volume", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_volume_24h", query: {"rwaSlug": "tesla"}, ruleCategory: "RWA"},
  {id: "nvidia-tokenized-market-cap", name: "Nvidia (NVDA) tokenized market cap", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_market_cap", query: {"rwaSlug": "nvidia"}, ruleCategory: "RWA"},
  {id: "nvidia-tokenized-volume-24h", name: "Nvidia (NVDA) tokenized 24-hour volume", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_volume_24h", query: {"rwaSlug": "nvidia"}, ruleCategory: "RWA"},
  {id: "apple-tokenized-market-cap", name: "Apple (AAPL) tokenized market cap", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_market_cap", query: {"rwaSlug": "apple"}, ruleCategory: "RWA"},
  {id: "apple-tokenized-volume-24h", name: "Apple (AAPL) tokenized 24-hour volume", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_volume_24h", query: {"rwaSlug": "apple"}, ruleCategory: "RWA"},
  {id: "spacex-tokenized-market-cap", name: "SpaceX (SPCX) tokenized market cap", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_market_cap", query: {"rwaSlug": "spacex"}, ruleCategory: "RWA"},
  {id: "spacex-tokenized-volume-24h", name: "SpaceX (SPCX) tokenized 24-hour volume", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_volume_24h", query: {"rwaSlug": "spacex"}, ruleCategory: "RWA"},
  {id: "spy-tokenized-market-cap", name: "S&P 500 ETF (SPY) tokenized market cap", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_market_cap", query: {"rwaSlug": "spy"}, ruleCategory: "RWA"},
  {id: "spy-tokenized-volume-24h", name: "S&P 500 ETF (SPY) tokenized 24-hour volume", group: "Tokenized stocks", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "tokenized_volume_24h", query: {"rwaSlug": "spy"}, ruleCategory: "RWA"},
  {id: "usyc-market-cap", name: "Circle USYC market cap", group: "Tokenized treasuries", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "market_cap", query: {"cmcSlug": "hashnote-usyc"}, ruleCategory: "RWA"},
  {id: "ousg-market-cap", name: "Ondo OUSG market cap", group: "Tokenized treasuries", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "market_cap", query: {"cmcSlug": "ondo-short-term-us-government-bond-fund"}, ruleCategory: "RWA"},
  {id: "usdy-market-cap", name: "Ondo USDY market cap", group: "Tokenized treasuries", unit: "USD", sourceId: "coinmarketcap-rwa", metric: "market_cap", query: {"cmcSlug": "ondo-us-dollar-yield"}, ruleCategory: "RWA"},
  {id: "buidl-fund-value", name: "BlackRock BUIDL total fund value", group: "Tokenized treasuries", unit: "USD", sourceId: "rwapipe", metric: "total_tvl", query: {"fundSymbol": "BUIDL", "cmcSlug": "blackrock-usd-institutional-digital-liquidity-fund"}, ruleCategory: "RWA"},
  {id: "usdy-fund-value", name: "Ondo USDY total fund value", group: "Tokenized treasuries", unit: "USD", sourceId: "rwapipe", metric: "total_tvl", query: {"fundSymbol": "USDY", "cmcSlug": "ondo-us-dollar-yield"}, ruleCategory: "RWA"},
  {id: "benji-fund-value", name: "Franklin BENJI total fund value", group: "Tokenized treasuries", unit: "USD", sourceId: "rwapipe", metric: "total_tvl", query: {"fundSymbol": "BENJI"}, ruleCategory: "RWA"},
  {id: "usyc-yield", name: "Circle USYC yield", group: "Tokenized treasuries", unit: "percent", sourceId: "rwapipe", metric: "apy", query: {"fundSymbol": "USYC", "cmcSlug": "hashnote-usyc"}, ruleCategory: "RWA"},
  {id: "usdy-yield", name: "Ondo USDY yield", group: "Tokenized treasuries", unit: "percent", sourceId: "rwapipe", metric: "apy", query: {"fundSymbol": "USDY", "cmcSlug": "ondo-us-dollar-yield"}, ruleCategory: "RWA"},
  {id: "buidl-value-change-24h", name: "BlackRock BUIDL 24-hour change in total value", group: "Tokenized treasuries", unit: "percent", sourceId: "rwapipe", metric: "tvl_change_24h", query: {"fundSymbol": "BUIDL", "cmcSlug": "blackrock-usd-institutional-digital-liquidity-fund"}, ruleCategory: "RWA"},
  {id: "benji-value-change-24h", name: "Franklin BENJI 24-hour change in total value", group: "Tokenized treasuries", unit: "percent", sourceId: "rwapipe", metric: "tvl_change_24h", query: {"fundSymbol": "BENJI"}, ruleCategory: "RWA"},
  {id: "usdy-value-change-24h", name: "Ondo USDY 24-hour change in total value", group: "Tokenized treasuries", unit: "percent", sourceId: "rwapipe", metric: "tvl_change_24h", query: {"fundSymbol": "USDY", "cmcSlug": "ondo-us-dollar-yield"}, ruleCategory: "RWA"},
  // US economic releases (owner, 28 Dec 2026: read from FRED, as the markets are, since BLS's free API refuses the bot).
  // One value per release period (a month, or a week for jobless claims), kept as first published: later revisions are
  // not stored. Each feed ID is unchanged from its BLS days and the figures are the same measures.
  {id:"us-cpi-yoy", name: "US inflation (CPI, all items), year-on-year", group: "US economic releases", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "CPIAUCNS", units: "pc1"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-core-cpi-yoy", name: "US core inflation (CPI excluding food and energy), year-on-year", group: "US economic releases", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "CPILFENS", units: "pc1"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-unemployment-rate", name: "US unemployment rate", group: "US economic releases", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "UNRATE"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-nonfarm-payrolls-change", name: "US nonfarm payrolls, monthly change", group: "US economic releases", unit: "thousand jobs", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "PAYEMS", units: "chg"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-ppi-mom", name: "US producer prices (final demand), month-on-month", group: "US economic releases", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "PPIFIS", units: "pch"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-job-openings", name: "US job openings", group: "US economic releases", unit: "thousand openings", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "JTSJOL"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-retail-sales-mom", name: "US retail sales, month-on-month", group: "US economic releases", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "RSAFS", units: "pch"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-industrial-production-mom", name: "US industrial production, month-on-month", group: "US economic releases", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "INDPRO", units: "pch"}, ruleCategory: "Economics", monthly: true, reader: "fred"},
  {id:"us-initial-jobless-claims", name: "US initial jobless claims (weekly)", group: "US economic releases", unit: "claims", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "ICSA"}, ruleCategory: "Economics", reader: "fred"},
  {id:"us-continuing-jobless-claims", name: "US continuing jobless claims (weekly)", group: "US economic releases", unit: "claims", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "CCSA"}, ruleCategory: "Economics", reader: "fred"},
  {id:"us-weekly-economic-index", name: "US Weekly Economic Index", group: "US economic releases", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "WEI"}, ruleCategory: "Economics", reader: "fred"},
  // Economics (December 2026): FRED daily rates and commodities, World Bank annual figures, IMF outlook.
  {id: "us-10y-treasury-yield", name: "US 10-year Treasury yield", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DGS10"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-2y-treasury-yield", name: "US 2-year Treasury yield", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DGS2"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-fed-funds-effective-rate", name: "US effective federal funds rate", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DFF"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-fed-funds-target-upper", name: "US federal funds target range, upper limit", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DFEDTARU"}, ruleCategory: "Economics", reader: "fred"},
  {id: "wti-crude-oil-usd", name: "WTI crude oil price (Cushing, spot)", group: "US rates and commodities", unit: "USD per barrel", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DCOILWTICO"}, ruleCategory: "Economics", reader: "fred"},
  {id: "brent-crude-oil-usd", name: "Brent crude oil price (Europe, spot)", group: "US rates and commodities", unit: "USD per barrel", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DCOILBRENTEU"}, ruleCategory: "Economics", reader: "fred"},
  {id: "vix-volatility-index", name: "CBOE Volatility Index (VIX), close", group: "US rates and commodities", unit: "index", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "VIXCLS"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-dollar-index-broad", name: "US dollar index (broad, goods and services)", group: "US rates and commodities", unit: "index", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DTWEXBGS"}, ruleCategory: "Economics", reader: "fred"},
  // Owner, 28 Dec 2026: the rates the markets read every day or week.
  {id: "us-3m-treasury-bill-yield", name: "US 3-month Treasury bill yield", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DGS3MO"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-5y-treasury-yield", name: "US 5-year Treasury yield", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DGS5"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-30y-treasury-yield", name: "US 30-year Treasury yield", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "DGS30"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-10y-minus-2y-treasury-spread", name: "US 10-year minus 2-year Treasury yield", group: "US rates and commodities", unit: "percentage points", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "T10Y2Y"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-5y-inflation-expectation", name: "US 5-year expected inflation (breakeven)", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "T5YIE"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-10y-inflation-expectation", name: "US 10-year expected inflation (breakeven)", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "T10YIE"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-sofr", name: "Secured Overnight Financing Rate (SOFR)", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "SOFR"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-regular-gasoline-usd", name: "US regular petrol price, national average (weekly)", group: "US rates and commodities", unit: "USD per gallon", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "GASREGW"}, ruleCategory: "Economics", reader: "fred"},
  {id: "us-real-gdp-growth-quarterly", name: "US real GDP growth, quarter on quarter (annualized)", group: "US rates and commodities", unit: "percent", sourceId: "fred", metric: "observations.0.value", query: {seriesId: "A191RL1Q225SBEA"}, ruleCategory: "Economics", reader: "fred"},
  {id: "ng-gdp-growth-annual", name: "Nigeria real GDP growth (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "NGA", indicator: "NY.GDP.MKTP.KD.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "ng-inflation-annual", name: "Nigeria inflation, consumer prices (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "NGA", indicator: "FP.CPI.TOTL.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "gh-gdp-growth-annual", name: "Ghana real GDP growth (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "GHA", indicator: "NY.GDP.MKTP.KD.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "gh-inflation-annual", name: "Ghana inflation, consumer prices (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "GHA", indicator: "FP.CPI.TOTL.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "ke-gdp-growth-annual", name: "Kenya real GDP growth (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "KEN", indicator: "NY.GDP.MKTP.KD.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "ke-inflation-annual", name: "Kenya inflation, consumer prices (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "KEN", indicator: "FP.CPI.TOTL.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "za-gdp-growth-annual", name: "South Africa real GDP growth (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "ZAF", indicator: "NY.GDP.MKTP.KD.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "za-inflation-annual", name: "South Africa inflation, consumer prices (annual, World Bank)", group: "African economies (World Bank)", unit: "percent", sourceId: "world-bank", metric: "1.0.value", query: {country: "ZAF", indicator: "FP.CPI.TOTL.ZG"}, ruleCategory: "Economics", reader: "world-bank-latest"},
  {id: "imf-ng-gdp-growth", name: "Nigeria real GDP growth, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "NGDP_RPCH", query: {country: "NGA", indicator: "NGDP_RPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-ng-inflation", name: "Nigeria inflation, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "PCPIPCH", query: {country: "NGA", indicator: "PCPIPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-gh-gdp-growth", name: "Ghana real GDP growth, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "NGDP_RPCH", query: {country: "GHA", indicator: "NGDP_RPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-gh-inflation", name: "Ghana inflation, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "PCPIPCH", query: {country: "GHA", indicator: "PCPIPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-ke-gdp-growth", name: "Kenya real GDP growth, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "NGDP_RPCH", query: {country: "KEN", indicator: "NGDP_RPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-ke-inflation", name: "Kenya inflation, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "PCPIPCH", query: {country: "KEN", indicator: "PCPIPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-za-gdp-growth", name: "South Africa real GDP growth, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "NGDP_RPCH", query: {country: "ZAF", indicator: "NGDP_RPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-za-inflation", name: "South Africa inflation, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "PCPIPCH", query: {country: "ZAF", indicator: "PCPIPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-us-gdp-growth", name: "United States real GDP growth, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "NGDP_RPCH", query: {country: "USA", indicator: "NGDP_RPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-us-inflation", name: "United States inflation, this year (IMF outlook)", group: "IMF outlook", unit: "percent", sourceId: "imf", metric: "PCPIPCH", query: {country: "USA", indicator: "PCPIPCH"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-ng-government-debt", name: "Nigeria government debt, this year (IMF outlook)", group: "IMF outlook", unit: "percent of GDP", sourceId: "imf", metric: "GGXWDG_NGDP", query: {country: "NGA", indicator: "GGXWDG_NGDP"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-gh-government-debt", name: "Ghana government debt, this year (IMF outlook)", group: "IMF outlook", unit: "percent of GDP", sourceId: "imf", metric: "GGXWDG_NGDP", query: {country: "GHA", indicator: "GGXWDG_NGDP"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-ke-government-debt", name: "Kenya government debt, this year (IMF outlook)", group: "IMF outlook", unit: "percent of GDP", sourceId: "imf", metric: "GGXWDG_NGDP", query: {country: "KEN", indicator: "GGXWDG_NGDP"}, ruleCategory: "Economics", reader: "imf-year"},
  {id: "imf-za-government-debt", name: "South Africa government debt, this year (IMF outlook)", group: "IMF outlook", unit: "percent of GDP", sourceId: "imf", metric: "GGXWDG_NGDP", query: {country: "ZAF", indicator: "GGXWDG_NGDP"}, ruleCategory: "Economics", reader: "imf-year"},
  // Owner, 28 Dec 2026: Nigerian Exchange index closes, the same figures the African stocks markets settle on. Read
  // once a day after the close from the free plan (2 calls a day: the All-Share closes and every index at once).
  {id: "ngx-all-share-index", name: "NGX All-Share Index, close", group: "African stocks", unit: "index points", sourceId: "ngnmarket", metric: "close", query: {stockIndex: "ASI"}, ruleCategory: "RWA", reader: "ngx-close"},
  {id: "ngx-oil-gas-index", name: "NGX Oil and Gas Index, close", group: "African stocks", unit: "index points", sourceId: "ngnmarket", metric: "close", query: {stockIndex: "NGXOILGAS"}, ruleCategory: "RWA", reader: "ngx-close"},
  {id: "ngx-consumer-goods-index", name: "NGX Consumer Goods Index, close", group: "African stocks", unit: "index points", sourceId: "ngnmarket", metric: "close", query: {stockIndex: "NGXCNSMRGDS"}, ruleCategory: "RWA", reader: "ngx-close"},
  {id: "ngx-industrial-goods-index", name: "NGX Industrial Goods Index, close", group: "African stocks", unit: "index points", sourceId: "ngnmarket", metric: "close", query: {stockIndex: "NGXINDUSTR"}, ruleCategory: "RWA", reader: "ngx-close"},
  {id: "ngx-insurance-index", name: "NGX Insurance Index, close", group: "African stocks", unit: "index points", sourceId: "ngnmarket", metric: "close", query: {stockIndex: "NGXINS"}, ruleCategory: "RWA", reader: "ngx-close"},
  {id: "ngx-pension-index", name: "NGX Pension Index, close", group: "African stocks", unit: "index points", sourceId: "ngnmarket", metric: "close", query: {stockIndex: "NGXPENSION"}, ruleCategory: "RWA", reader: "ngx-close"},
  // Mainnet only: more African currencies.
  {id: "usd-xof", name: "USD to XOF exchange rate", group: "Exchange rates", unit: "XOF", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "XOF"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "usd-xaf", name: "USD to XAF exchange rate", group: "Exchange rates", unit: "XAF", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "XAF"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "usd-mad", name: "USD to MAD exchange rate", group: "Exchange rates", unit: "MAD", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "MAD"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "usd-ugx", name: "USD to UGX exchange rate", group: "Exchange rates", unit: "UGX", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "UGX"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "usd-tzs", name: "USD to TZS exchange rate", group: "Exchange rates", unit: "TZS", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "TZS"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "usd-zmw", name: "USD to ZMW exchange rate", group: "Exchange rates", unit: "ZMW", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "ZMW"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "usd-etb", name: "USD to ETB exchange rate", group: "Exchange rates", unit: "ETB", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "ETB"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "usd-rwf", name: "USD to RWF exchange rate", group: "Exchange rates", unit: "RWF", sourceId: "exchangerate", metric: "rate", query: {"base": "USD", "quote": "RWF"}, ruleCategory: "Economics", mainnetOnly: true},
  {id: "eur-ngn", name: "EUR to NGN exchange rate", group: "Exchange rates", unit: "NGN", sourceId: "exchangerate", metric: "rate", query: {"base": "EUR", "quote": "NGN"}, ruleCategory: "Economics", mainnetOnly: true},
];

/** Pure: the feeds a network publishes (mainnet: all; testnet: all but the mainnet-only ones). */
export function feedsForNetwork(feeds: readonly DataFeed[], network: NetworkName): readonly DataFeed[] {
  return network === "mainnet" ? feeds : feeds.filter((feed) => !feed.mainnetOnly);
}

/** This deployment's feeds. */
export const DATA_FEEDS: readonly DataFeed[] = feedsForNetwork(ALL_DATA_FEEDS, NETWORK.name);

export function findDataFeed(id: string): DataFeed | undefined {
  return DATA_FEEDS.find((feed) => feed.id === id);
}
