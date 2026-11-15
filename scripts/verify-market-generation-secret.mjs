const secretName = "MARKET_GENERATION_TEMPLATES_JSON";
const raw = process.env[secretName];

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

if (!raw || !raw.trim()) {
  fail(`${secretName} is missing or empty.`);
}

let templates;
try {
  templates = JSON.parse(raw);
} catch {
  fail(`${secretName} is not valid JSON. The secret value was not printed.`);
}

if (!Array.isArray(templates) || templates.length === 0) {
  fail("The secret must contain a non-empty JSON array.");
}

const required = new Map([
  ["bitcoin", "BTC"],
  ["ethereum", "ETH"],
  ["binancecoin", "BNB"],
  ["solana", "SOL"],
  ["ripple", "XRP"],
]);
const excluded = new Set(["dogecoin", "cardano"]);
// Validators have a 3-hour window after close, so evidence must be prepared soon after close.
const MAX_RESOLUTION_DELAY_MINUTES = 90;
const coinGeckoTemplates = templates.filter(
  (item) => item && typeof item === "object" &&
    typeof item.sourceId === "string" &&
    item.sourceId.trim().toLowerCase() === "coingecko"
);

for (const item of coinGeckoTemplates) {
  const coinId = typeof item.query?.coinId === "string"
    ? item.query.coinId.trim().toLowerCase()
    : "";
  if (excluded.has(coinId)) {
    fail(`Excluded asset is present in CoinGecko templates: ${coinId}.`);
  }
}

for (const [coinId, ticker] of required) {
  const matches = coinGeckoTemplates.filter(
    (item) => typeof item.query?.coinId === "string" &&
      item.query.coinId.trim().toLowerCase() === coinId
  );
  // One template per asset, or an ABOVE and a BELOW template per asset.
  if (matches.length < 1 || matches.length > 2) {
    fail(`${ticker} must have one or two CoinGecko templates (one ABOVE, optionally one BELOW); found ${matches.length}.`);
  }
  const comparisons = matches.map((item) => item.comparison);
  if (new Set(comparisons).size !== comparisons.length || !comparisons.includes("ABOVE")) {
    fail(`${ticker} (${coinId}) needs exactly one ABOVE template and at most one BELOW template.`);
  }

  for (const item of matches) {
    // A target is either a fixed number or worked out from the live price when a market is generated.
    const fixedTarget =
      typeof item.targetValue === "number" &&
      Number.isFinite(item.targetValue) &&
      item.targetValue > 0;
    const priceRelativeTarget =
      item.targetMode === "percent_from_spot" &&
      typeof item.targetOffsetPercent === "number" &&
      Number.isFinite(item.targetOffsetPercent) &&
      // ABOVE targets sit above the current price and BELOW targets sit below it.
      ((item.comparison === "ABOVE" && item.targetOffsetPercent > 0) ||
        (item.comparison === "BELOW" && item.targetOffsetPercent < 0)) &&
      item.targetValue === undefined &&
      typeof item.question === "string" &&
      item.question.includes("{{targetValue}}");
    const valid =
      item.category === "Digital Assets" &&
      item.metric === "market_data.current_price.usd" &&
      (item.comparison === "ABOVE" || item.comparison === "BELOW") &&
      (fixedTarget || priceRelativeTarget) &&
      typeof item.currency === "string" &&
      item.currency.toUpperCase() === "USD" &&
      typeof item.query?.vsCurrency === "string" &&
      item.query.vsCurrency.toLowerCase() === "usd" &&
      Number.isInteger(item.closeAfterMinutes) &&
      item.closeAfterMinutes >= 5 &&
      Number.isInteger(item.resolveAfterMinutes) &&
      item.resolveAfterMinutes > item.closeAfterMinutes &&
      (item.closeAtUtc === undefined || /^([01]\d|2[0-3]):[0-5]\d$/.test(item.closeAtUtc)) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0;

    if (!valid) {
      fail(`${ticker} (${coinId}, ${item.comparison}) is present but has invalid or incomplete market settings.`);
    }
    if (item.resolveAfterMinutes - item.closeAfterMinutes > MAX_RESOLUTION_DELAY_MINUTES) {
      fail(`${ticker} (${coinId}) resolves more than ${MAX_RESOLUTION_DELAY_MINUTES} minutes after it closes; validators would run out of time.`);
    }
    console.log(`PASS ${ticker} ${item.comparison}: CoinGecko ID and market settings are valid (${priceRelativeTarget ? "price-relative target" : "fixed target"}).`);
  }
}

console.log("PASS DOGE and ADA are absent from CoinGecko templates.");
console.log("SUCCESS: the secret contains valid BTC, ETH, BNB, SOL and XRP templates.");
console.log("The secret contents were not printed. No database or market-generation code was run.");
