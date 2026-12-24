import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalKey = process.env.COINGECKO_API_KEY;
const originalFetch = globalThis.fetch;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";

const { database } = await import("../config/database.js");
const { getMarketAssetIdentity } = await import("./marketAssetIdentity.js");

if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;

before(() => {
  process.env.COINGECKO_API_KEY = "test-key";
  // No real database in unit tests: the stored fallback is simply empty.
  db.query = async () => ({ rows: [] });
});

after(() => {
  db.query = originalQuery;
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.COINGECKO_API_KEY;
  else process.env.COINGECKO_API_KEY = originalKey;
});

test("coins requested together are fetched in one request and then served from cache", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify([
      { id: "bitcoin", name: "Bitcoin", image: "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png", current_price: 1 },
      { id: "ethereum", name: "Ethereum", image: "https://coin-images.coingecko.com/coins/images/279/large/ethereum.png", current_price: 1 },
    ]), { status: 200 });
  }) as typeof fetch;

  const [first, second, third] = await Promise.all([
    getMarketAssetIdentity({ coinId: "bitcoin" }),
    getMarketAssetIdentity({ coinId: "ethereum" }),
    getMarketAssetIdentity({ coinId: "bitcoin" }),
  ]);
  assert.equal(calls, 1, "one request must cover every coin on the page");
  assert.equal(first?.name, "Bitcoin");
  assert.equal(second?.name, "Ethereum");
  assert.equal(third?.logoUrl, first?.logoUrl);

  await getMarketAssetIdentity({ coinId: "bitcoin" });
  assert.equal(calls, 1, "a cached logo must not trigger another request");
});

test("a failed lookup returns no logo and is remembered instead of retried immediately", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response("", { status: 429 });
  }) as typeof fetch;

  assert.equal(await getMarketAssetIdentity({ coinId: "solana" }), null);
  assert.equal(await getMarketAssetIdentity({ coinId: "solana" }), null);
  assert.equal(calls, 1, "a rate-limited coin must not be requested again straight away");
});

test("a missing text and no coin or protocol yields no identity without any request", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("[]"); }) as typeof fetch;
  assert.equal(await getMarketAssetIdentity({}), null);
  assert.equal(calls, 0);
});

test("a logo saved in the database this week is used without asking CoinGecko (restarts and a second server)", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("[]"); }) as typeof fetch;
  const saved = db.query;
  db.query = async (sql: string, values?: unknown[]) => {
    if (/SELECT name, logo_url, updated_at/.test(sql) && values?.[0] === "coin:tether") {
      return { rows: [{ name: "Tether", logo_url: "https://coin-images.coingecko.com/coins/images/325/large/Tether.png", updated_at: new Date(Date.now() - 3 * 86_400_000) }] };
    }
    return { rows: [] };
  };
  try {
    const identity = await getMarketAssetIdentity({ coinId: "tether" });
    assert.equal(identity?.name, "Tether");
    assert.equal(calls, 0, "a stored logo from this week must not cost a CoinGecko request");
  } finally {
    db.query = saved;
  }
});

test("a coin CoinGecko answers for without a logo is not asked about again on the next page view", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("[]", { status: 200 }); }) as typeof fetch;
  assert.equal(await getMarketAssetIdentity({ coinId: "not-a-coingecko-coin" }), null);
  assert.equal(await getMarketAssetIdentity({ coinId: "not-a-coingecko-coin" }), null);
  assert.equal(calls, 1, "the answer that there is no logo must be remembered");
});
