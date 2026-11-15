import { strict as assert } from "node:assert";
import test, { afterEach, beforeEach } from "node:test";
import { fetchCoinMarketsByIds } from "./coingeckoBulk.js";

const originalFetch = globalThis.fetch;
const originalKey = process.env.COINGECKO_API_KEY;
const originalPlan = process.env.COINGECKO_API_PLAN;

beforeEach(() => {
  process.env.COINGECKO_API_KEY = "test-key";
  delete process.env.COINGECKO_API_PLAN;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.COINGECKO_API_KEY;
  else process.env.COINGECKO_API_KEY = originalKey;
  if (originalPlan === undefined) delete process.env.COINGECKO_API_PLAN;
  else process.env.COINGECKO_API_PLAN = originalPlan;
});

test("requests all coins in one call and parses prices and logos", async () => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(JSON.stringify([
      { id: "bitcoin", name: "Bitcoin", image: "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png", current_price: 118432 },
      { id: "ripple", name: "XRP", image: "http://evil.example.com/x.png", current_price: 2.87 },
      { id: "solana", name: "Solana", image: "https://assets.coingecko.com/coins/images/4128/large/solana.png", current_price: 0 },
    ]), { status: 200 });
  }) as typeof fetch;

  const rows = await fetchCoinMarketsByIds(["Bitcoin", "ripple", "bitcoin", "solana"]);

  assert.equal(calls.length, 1, "all coins must be requested in a single call");
  assert.match(calls[0].url, /ids=bitcoin%2Cripple%2Csolana/);
  assert.equal(calls[0].headers["x-cg-demo-api-key"], "test-key");
  assert.equal(rows.get("bitcoin")?.currentPrice, 118432);
  assert.equal(rows.get("bitcoin")?.imageUrl, "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png");
  assert.equal(rows.get("ripple")?.imageUrl, null, "an untrusted image host must be rejected");
  assert.equal(rows.get("ripple")?.currentPrice, 2.87);
  assert.equal(rows.get("solana")?.currentPrice, null, "a zero price is treated as unavailable");
});

test("reports a rate limit clearly", async () => {
  globalThis.fetch = (async () => new Response("", { status: 429 })) as typeof fetch;
  await assert.rejects(fetchCoinMarketsByIds(["bitcoin"]), /rate limit/i);
});

test("fails with a clear message when the API key is missing", async () => {
  delete process.env.COINGECKO_API_KEY;
  await assert.rejects(fetchCoinMarketsByIds(["bitcoin"]), /COINGECKO_API_KEY/);
});

test("rejects malformed coin IDs before any request is made", async () => {
  let called = false;
  globalThis.fetch = (async () => { called = true; return new Response("[]"); }) as typeof fetch;
  await assert.rejects(fetchCoinMarketsByIds(["bitcoin&evil=1"]), /Invalid CoinGecko coin IDs/);
  assert.equal(called, false);
});

test("returns an empty map without a request when no IDs are given", async () => {
  let called = false;
  globalThis.fetch = (async () => { called = true; return new Response("[]"); }) as typeof fetch;
  const rows = await fetchCoinMarketsByIds([]);
  assert.equal(rows.size, 0);
  assert.equal(called, false);
});
