import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

let motd: typeof import("./marketOfTheDay.js");
const originalDatabaseUrl = process.env.DATABASE_URL;
before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  motd = await import("./marketOfTheDay.js");
});
after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const now = Date.parse("2026-12-05T08:00:00Z");
const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
const candidate = (id: string, extra: Partial<import("./marketOfTheDay.js").MotdCandidate> = {}) => ({
  id, question: `Q ${id}`, category: "Crypto", closesAt: at(20), sourceId: "coingecko", query: {}, headlineAt: null, pool: 0, ...extra,
});

test("a big match beats a busy coin market; a release day beats a one-big-club match", () => {
  const match = candidate("match", { sourceId: "football-data", query: { homeTeam: "Real Madrid CF", awayTeam: "Arsenal FC" }, closesAt: at(30) });
  const coin = candidate("coin", { pool: 400 });
  assert.deepEqual(motd.pickMarketOfTheDay([coin, match], now), { id: "match", reason: "Big match" });
  const cpi = candidate("cpi", { sourceId: "bls", closesAt: at(10) });
  const small = candidate("small", { sourceId: "football-data", query: { homeTeam: "Brighton", awayTeam: "Arsenal FC" } });
  assert.equal(motd.pickMarketOfTheDay([small, cpi], now)!.id, "cpi");
});

test("the owner's headline pinned today wins; nothing closing within 2 hours or after 8 days qualifies", () => {
  const pinned = candidate("pinned", { headlineAt: at(-1) });
  const match = candidate("match", { sourceId: "football-data", query: { homeTeam: "Real Madrid CF", awayTeam: "Arsenal FC" } });
  assert.deepEqual(motd.pickMarketOfTheDay([match, pinned], now), { id: "pinned", reason: "Owner's pick" });
  assert.equal(motd.pickMarketOfTheDay([candidate("soon", { closesAt: at(1) }), candidate("far", { closesAt: at(24 * 9) })], now), null);
});

test("the seed amount is a setting (default 5)", () => {
  assert.equal(motd.seedAmount({}), 5);
  assert.equal(motd.seedAmount({ MARKET_OF_THE_DAY_SEED: "20" }), 20);
});
