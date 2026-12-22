import assert from "node:assert/strict";
import { before, test } from "node:test";

let statsMarket: typeof import("./engagementStore.js").statsMarket;

before(async () => {
  // The store imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ statsMarket } = await import("./engagementStore.js"));
});

const picture = `data:image/png;base64,${"A".repeat(40)}`;

test("My stats gets each settled market without its picture, and whether it is a Community market", () => {
  const proposed = statsMarket("Will the bridge open?", "Regional", {
    description: "d", closes_at: "2026-12-20T10:00:00Z", sport: null, origin: "MANUAL",
    rule: { sourceId: "human-validation", metric: "x", query: { image: picture, kind: "event" } },
  });
  assert.equal(proposed.community, true);
  assert.equal(proposed.resolutionRule?.query?.image, undefined);
  assert.equal(proposed.resolutionRule?.query?.kind, "event");
  assert.equal(proposed.closesAt, "2026-12-20T10:00:00.000Z");

  const withPicture = statsMarket("Will BTC close above 100k?", "Digital Assets", {
    description: null, closes_at: null, sport: null, origin: "MANUAL", rule: { sourceId: "coingecko", query: { image: picture } },
  });
  assert.equal(withPicture.community, true);

  const automated = statsMarket("Will gold rise?", "RWA", {
    description: null, closes_at: null, sport: null, origin: "AUTOMATED", rule: { sourceId: "human-validation", query: { image: picture } },
  });
  assert.equal(automated.community, false);

  const plain = statsMarket("Will it rain in Lagos?", "Regional", {
    description: null, closes_at: null, sport: null, origin: "AUTOMATED", rule: { sourceId: "open-meteo", query: { kind: "precipitation" } },
  });
  assert.equal(plain.community, false);
  assert.equal(plain.resolutionRule?.sourceId, "open-meteo");
  assert.equal(statsMarket("q", "Sports", { description: null, closes_at: null, sport: "tennis", origin: null, rule: null }).resolutionRule, null);
});
