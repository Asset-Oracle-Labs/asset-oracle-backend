export type MarketDataCategory = "Digital Assets" | "Sports" | "Economics" | "RWA" | "Regional";

export const CATEGORY_PROVIDER_ALLOWLIST: Record<MarketDataCategory, readonly string[]> = {
  // CoinGecko prices; Asset Chain tokens (the Regional Tokens tab) read on-chain facts or AssetClaw Markets (partner).
  // CoinMarketCap (owner, 28 Dec 2026): Fear and Greed, Altcoin Season, Bitcoin's share, the market's and
  // stablecoins' value, coin against coin and coin rank (Crypto > 24 hours and 7 days).
  "Digital Assets": ["coingecko", "assetchain", "assetclaw", "assetchain-network", "coinmarketcap"],
  // Football match markets read football-data.org; NBA game markets read API-Sports (api-nba); NFL game markets
  // read API-Sports American Football (api-american-football); tennis matches read the Live Tennis API
  // (livetennisapi). API-Football and Sportmonks stay disabled for now.
  // Highlightly (22 Dec 2026): extra soccer competitions and NHL games. Rugby, cricket and F1 have no new templates
  // (owner, 22 Dec 2026) but stay allowed so markets already open can settle.
  Sports: ["football-data", "api-nba", "api-american-football", "livetennisapi", "api-mma", "api-rugby", "cricketdata", "jolpica-f1", "highlightly-soccer", "highlightly-nhl", "highlightly-ncaab"],
  // World Bank stays allowed so any market already open on it can still resolve; new templates do not use it.
  // BLS: official US releases (CPI, jobs, PPI), settled on the published figure.
  // official-release: validator-decided markets on official announcements from the release calendar.
  // IMF: World Economic Outlook markets, settled on the outlook published on a date in the release calendar.
  Economics: ["world-bank", "fred", "exchangerate", "bls", "official-release", "imf"],
  // CoinMarketCap RWA: tokenized stocks, ETFs and treasuries (price, market cap, 24-hour volume).
  // RWA Pipe: tokenized treasury funds (24-hour value change and yield).
  // CoinGecko: tokenized stocks (xStocks) priced like any coin (Milestone 3). CoinMarketCap RWA (owner, 28 Dec 2026):
  // tokenised value of stocks across issuers (Stock), gold (Commodities) and a treasury category (Yield).
  // FRED (owner, 22 Dec 2026): weekly WTI and Brent oil (Commodities) and US petrol (Fuel).
  // DeFiLlama also serves savings and staking rates (yields pools) for the Yield tab.
  // official-release: Wealth net-worth markets, decided by validators from Forbes real-time (lines set by Support).
  // African stocks (owner, 27 Dec 2026): NGX indices from NGN Market (ngnmarket), other exchanges from Mansa (mansa).
  RWA: ["defillama", "dexscreener", "coinmarketcap-rwa", "rwapipe", "coingecko", "fred", "official-release", "ngnmarket", "mansa"],
  // Regional factual markets: GDELT for screened reporting; Open-Meteo for weather; World Bank and FX for published data.
  // Milestone 3: USGS earthquakes, NASA FIRMS satellite fires and Wikipedia page views (all automatic, with history).
  Regional: ["gdelt", "open-meteo", "world-bank", "exchangerate", "official-release", "usgs", "nasa-firms", "wikipedia", "afriflux"],
};

export type ProviderSelection = {
  category: MarketDataCategory;
  sourceId?: string;
};

/**
 * Returns only the providers eligible for the requested market category.
 * If a market specifies a sourceId, only that exact provider is selected.
 * This function performs no network requests; callers must invoke it for the
 * market currently being processed, never as a global fan-out.
 */
export function selectProvidersForMarket(input: ProviderSelection): string[] {
  const allowed = CATEGORY_PROVIDER_ALLOWLIST[input.category];
  if (!allowed) throw new Error("Unsupported market data category.");
  if (input.sourceId !== undefined) {
    const requested = input.sourceId.trim().toLowerCase();
    if (!allowed.includes(requested)) {
      throw new Error(`Provider "${requested}" is not approved for the ${input.category} market category.`);
    }
    return [requested];
  }
  return [...allowed];
}
