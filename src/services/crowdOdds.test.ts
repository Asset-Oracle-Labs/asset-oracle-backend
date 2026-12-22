import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { finalResult, oddsHistoryEnabled, probabilityYes, publicCrowd } = await import("./crowdOdds.js");
const { toCsv } = await import("./csv.js");
const { ALL_DATA_FEEDS, feedsForNetwork } = await import("./dataFeedCatalog.js");

test("the crowd's probability of YES comes from the two pools", () => {
  assert.equal(probabilityYes(75n, 25n), 0.75);
  assert.equal(probabilityYes(1n, 2n), 0.3333);
  assert.equal(probabilityYes(0n, 0n), null);
  assert.deepEqual(publicCrowd({ yes: 3n * 10n ** 18n, no: 10n ** 18n, total: 4n * 10n ** 18n, outcome: 0, status: 0, resolvedAt: null }), {
    probabilityYes: 0.75, yesPool: "3000000000000000000", noPool: "1000000000000000000", totalStaked: "4000000000000000000",
  });
  assert.equal(publicCrowd(null), null);
});

test("a result is final only once the contract settles, refunds or cancels the market", () => {
  assert.equal(finalResult({ outcome: 1, status: 3 }), "YES");
  assert.equal(finalResult({ outcome: 2, status: 3 }), "NO");
  assert.equal(finalResult({ outcome: 3, status: 3 }), "INVALID");
  assert.equal(finalResult({ outcome: 0, status: 4 }), "REFUNDED");
  assert.equal(finalResult({ outcome: 0, status: 5 }), "CANCELLED");
  assert.equal(finalResult({ outcome: 1, status: 2 }), null, "disputed is not final");
  assert.equal(finalResult({ outcome: 0, status: 0 }), null);
});

test("odds history is recorded on mainnet by default, never on testnet unless switched on", () => {
  assert.equal(oddsHistoryEnabled({}, "mainnet"), true);
  assert.equal(oddsHistoryEnabled({}, "testnet"), false);
  assert.equal(oddsHistoryEnabled({ ODDS_HISTORY_ENABLED: "true" }, "testnet"), true);
  assert.equal(oddsHistoryEnabled({ ODDS_HISTORY_ENABLED: "false" }, "mainnet"), false);
});

test("CSV quotes what needs quoting and defuses spreadsheet formulas", () => {
  const csv = toCsv(["a", "b"], [{ a: "x,y", b: 'say "hi"' }, { a: "=SUM(A1)", b: -5 }, { a: null, b: { k: 1 } }]);
  assert.equal(csv, 'a,b\r\n"x,y","say ""hi"""\r\n\'=SUM(A1),-5\r\n,"{""k"":1}"\r\n');
});

test("mainnet publishes the extra African currencies; testnet keeps its original feeds", () => {
  const testnet = feedsForNetwork(ALL_DATA_FEEDS, "testnet");
  const mainnet = feedsForNetwork(ALL_DATA_FEEDS, "mainnet");
  assert.ok(mainnet.length > testnet.length);
  assert.ok(mainnet.some((feed) => feed.id === "usd-xof"));
  assert.ok(!testnet.some((feed) => feed.id === "usd-xof"));
  assert.ok(testnet.some((feed) => feed.id === "usd-ngn"));
  assert.equal(new Set(mainnet.map((feed) => feed.id)).size, mainnet.length, "feed ids are unique");
});

test("an official figure is verified only when three validators entered the same number", async () => {
  const { consensusFigure } = await import("./verifiedIndicators.js");
  assert.deepEqual(consensusFigure([45.21, 45.21, 45.210000001, 45.3]), { value: 45.21, agreeing: 3 });
  assert.equal(consensusFigure([45.21, 45.21, 45.3, null]), null);
  assert.equal(consensusFigure([]), null);
});

test("odds are recorded in 10-minute slots", async () => {
  const { oddsSlot, ODDS_SLOT_MS } = await import("./crowdOdds.js");
  assert.equal(ODDS_SLOT_MS, 600_000);
  assert.equal(oddsSlot(Date.parse("2026-12-22T17:19:59Z")).toISOString(), "2026-12-22T17:10:00.000Z");
  assert.equal(oddsSlot(Date.parse("2026-12-22T17:20:00Z")).toISOString(), "2026-12-22T17:20:00.000Z");
});
