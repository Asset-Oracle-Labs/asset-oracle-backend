import test from "node:test";
import assert from "node:assert/strict";
import { checkQuoteFreshness, parseCmcRwaLogos, parseCmcRwaQuotes } from "./coinmarketcapRwa.js";

const reply = {
  status: { error_code: 0 },
  data: {
    rwa_assets: [
      {
        name: "Tesla, Inc.", symbol: "TSLA", slug: "tesla", rwa_id: 2, asset_type: "stock",
        average_tokenized_price: 410.5, tokenized_market_cap: 122_580_000, tokenized_volume_24h: 45_340_000,
        last_updated: "2026-11-18T18:00:00.000Z",
      },
      { name: "No time", slug: "broken", tokenized_market_cap: 5 },
    ],
  },
};

test("quotes are read by slug with CoinMarketCap's own update time", () => {
  const quotes = parseCmcRwaQuotes(reply);
  assert.equal(quotes.size, 1, "a row without last_updated is dropped");
  const tesla = quotes.get("tesla")!;
  assert.equal(tesla.tokenized_market_cap, 122_580_000);
  assert.equal(tesla.tokenized_volume_24h, 45_340_000);
  assert.equal(tesla.last_updated, "2026-11-18T18:00:00.000Z");
});

test("a quote is accepted only when it is fresh for the observation time", () => {
  const observation = Date.parse("2026-11-18T18:05:00Z");
  const quote = { last_updated: "2026-11-18T18:00:00Z" };
  assert.doesNotThrow(() => checkQuoteFreshness(quote, observation, observation + 10 * 60_000));
  assert.throws(() => checkQuoteFreshness({ last_updated: "2026-11-18T17:30:00Z" }, observation, observation + 60_000), /older than 15 minutes/);
  assert.throws(() => checkQuoteFreshness(quote, observation, observation + 60 * 60_000), /Too late/);
});

test("logos are taken from the about block and only from CoinMarketCap's image hosts", () => {
  const logos = parseCmcRwaLogos({ data: { rwa_assets: [
    { slug: "tesla", name: "Tesla", about: { logo: "https://s2.coinmarketcap.com/static/img/rwa/64x64/2.png" } },
    { slug: "evil", name: "Evil", about: { logo: "https://example.com/x.png" } },
  ] } });
  assert.equal(logos.get("tesla")?.logoUrl, "https://s2.coinmarketcap.com/static/img/rwa/64x64/2.png");
  assert.equal(logos.has("evil"), false);
});
