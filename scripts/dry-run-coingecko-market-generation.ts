import "dotenv/config";

// marketProposalGenerator imports the database pool module. A placeholder URL keeps
// this read-only script importable without granting it a real database connection.
process.env.DATABASE_URL ??= "postgres://dry-run:dry-run@127.0.0.1:5432/dry_run";

const { parseGenerationTemplates } = await import("../src/services/marketProposalGenerator.js");
const { coingeckoHistoricalPrice } = await import("../src/services/dataProviders.js");

const expected = [
  { symbol: "BTC", coinId: "bitcoin" },
  { symbol: "ETH", coinId: "ethereum" },
  { symbol: "BNB", coinId: "binancecoin" },
  { symbol: "SOL", coinId: "solana" },
  { symbol: "XRP", coinId: "ripple" },
] as const;

const raw = process.env.MARKET_GENERATION_TEMPLATES_JSON?.trim();
if (!raw) throw new Error("MARKET_GENERATION_TEMPLATES_JSON is required.");

const templates = parseGenerationTemplates(raw);
if (templates.length !== expected.length) {
  throw new Error(`Expected exactly ${expected.length} CoinGecko templates; found ${templates.length}.`);
}
if (templates.some((template) => template.category !== "Digital Assets" || template.sourceId.trim().toLowerCase() !== "coingecko")) {
  throw new Error("Every dry-run template must use the Digital Assets category and CoinGecko provider.");
}

const byCoinId = new Map<string, (typeof templates)[number]>();
for (const template of templates) {
  const coinId = template.query.coinId;
  if (typeof coinId !== "string" || byCoinId.has(coinId)) {
    throw new Error("Templates must contain unique CoinGecko query.coinId values.");
  }
  byCoinId.set(coinId, template);
}
for (const asset of expected) {
  if (!byCoinId.has(asset.coinId)) throw new Error(`Missing configured ${asset.symbol} template (${asset.coinId}).`);
}
for (const forbidden of ["dogecoin", "cardano"]) {
  if (byCoinId.has(forbidden)) throw new Error(`Unexpected excluded asset in configuration: ${forbidden}.`);
}

if (!process.env.COINGECKO_API_KEY?.trim()) {
  throw new Error("COINGECKO_API_KEY is not configured.");
}

const observationTime = new Date(Date.now() - 10 * 60_000).toISOString();
const failures: string[] = [];
console.log("Read-only market-generation dry run");
console.log("Validated five Digital Assets templates; no database connection or writes are performed.");
console.log(`Historical observation target: ${observationTime}`);

for (const asset of expected) {
  try {
    const result = await coingeckoHistoricalPrice(asset.coinId, "usd", observationTime);
    const data = result.data as { market_data?: { current_price?: { usd?: number } }; historical_observation_time?: string };
    const price = data.market_data?.current_price?.usd;
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
      throw new Error("Historical USD price is missing or invalid.");
    }
    console.log(`PASS ${asset.symbol}: CoinGecko historical USD price available; observed at ${data.historical_observation_time}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown provider error";
    failures.push(`${asset.symbol}: ${message}`);
    console.error(`FAIL ${asset.symbol}: ${message}`);
  }
}

if (failures.length) throw new Error(`Dry run failed for ${failures.length} asset(s).`);
console.log("SUCCESS: all five templates passed configuration and CoinGecko historical-data checks.");
