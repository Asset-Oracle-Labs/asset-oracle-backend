import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const {
  carryoverPlan, applyTestnetPointsCarryover, CARRYOVER_EVENT_TYPE, parseTestnetPointsExport, testnetPointsSyncSettings,
  syncTestnetPointsOnce, startTestnetPointsSync, testnetPointsExport, DEFAULT_TESTNET_POINTS_SYNC_URL, MAX_SYNCED_POINTS,
} = await import("./testnetCarryover.js");
const { ALL_POINT_EVENT_TYPES, SEASON_EXCLUDED_TYPES } = await import("./pointsStore.js");
const { CAPPED_TYPES, BOOSTED_TYPES } = await import("./pointsEngine.js");
const { POINTS_FOR } = await import("./walletNotifications.js");

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const TEAM = "0x" + "c".repeat(40);

test("carryover plan keeps listed wallets with points, lowercases them, and leaves out team wallets and bad entries", () => {
  const plan = carryoverPlan(new Map([[A.toUpperCase().replace("0X", "0x"), 754], [B, 12], [TEAM, 400], ["0x123", 50], [`0x${"d".repeat(40)}`, 0]]), (wallet) => wallet === TEAM);
  assert.deepEqual(plan.upsert, [{ wallet: A, points: 754 }, { wallet: B, points: 12 }]);
  assert.deepEqual(plan.keep, [A, B]);
});

test("carryover never runs off mainnet", async () => {
  assert.equal(await applyTestnetPointsCarryover({ name: "testnet" }), null);
});

test("carried points count all-time only: a known type, out of seasons, the daily cap and the booster", () => {
  assert.ok((ALL_POINT_EVENT_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.ok((SEASON_EXCLUDED_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.ok(!(CAPPED_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.ok(!(BOOSTED_TYPES as readonly string[]).includes(CARRYOVER_EVENT_TYPE));
  assert.equal(POINTS_FOR[CARRYOVER_EVENT_TYPE], "your testnet points");
});

test("testnet export is read only when it is testnet's, non-empty and every row is a wallet with whole points", () => {
  const good = { network: "testnet", generatedAt: "2026-12-26T00:00:00Z", wallets: [[A.toUpperCase().replace("0X", "0x"), 1636], [B, 12]] };
  assert.deepEqual([...parseTestnetPointsExport(good)!], [[A, 1636], [B, 12]]);
  assert.equal(parseTestnetPointsExport({ ...good, network: "mainnet" }), null);
  assert.equal(parseTestnetPointsExport({ ...good, wallets: [] }), null);
  assert.equal(parseTestnetPointsExport({ ...good, wallets: [[A, 1.5]] }), null);
  assert.equal(parseTestnetPointsExport({ ...good, wallets: [[A, 0]] }), null);
  assert.equal(parseTestnetPointsExport({ ...good, wallets: [["0x123", 5]] }), null);
  assert.equal(parseTestnetPointsExport({ ...good, wallets: [[A, 5, 6]] }), null);
  assert.equal(parseTestnetPointsExport("nope"), null);
  assert.equal(parseTestnetPointsExport(null), null);
  assert.equal(parseTestnetPointsExport({ ...good, wallets: [[A, MAX_SYNCED_POINTS * 5]] })!.get(A), MAX_SYNCED_POINTS);
});

test("sync settings: on by default every 10 minutes from the testnet backend; off, address and minutes can change", () => {
  assert.deepEqual(testnetPointsSyncSettings({}), { enabled: true, url: DEFAULT_TESTNET_POINTS_SYNC_URL, everyMs: 600_000 });
  assert.equal(testnetPointsSyncSettings({ TESTNET_POINTS_SYNC: "off" }).enabled, false);
  assert.equal(testnetPointsSyncSettings({ TESTNET_POINTS_SYNC: "false" }).enabled, false);
  assert.equal(testnetPointsSyncSettings({ TESTNET_POINTS_SYNC_URL: "https://example.test/" }).url, "https://example.test");
  assert.equal(testnetPointsSyncSettings({ TESTNET_POINTS_SYNC_URL: "http://example.test" }).enabled, false);
  assert.equal(testnetPointsSyncSettings({ TESTNET_POINTS_SYNC_MINUTES: "30" }).everyMs, 1_800_000);
  assert.equal(testnetPointsSyncSettings({ TESTNET_POINTS_SYNC_MINUTES: "1" }).everyMs, 600_000);
});

test("sync never runs off mainnet or when switched off, and a failed or unreadable reply changes nothing", async () => {
  const settings = testnetPointsSyncSettings({});
  let calls = 0;
  const fetcher = (async () => { calls += 1; return new Response("{}", { status: 200 }); }) as typeof fetch;
  assert.equal(await syncTestnetPointsOnce(settings, { name: "testnet" }, fetcher), null);
  assert.equal(await syncTestnetPointsOnce({ ...settings, enabled: false }, { name: "mainnet" }, fetcher), null);
  assert.equal(calls, 0);
  // Mainnet, but the reply isn't a testnet points list: nothing is written (no database is reached in this test).
  assert.equal(await syncTestnetPointsOnce(settings, { name: "mainnet" }, fetcher), null);
  const down = (async () => new Response("down", { status: 503 })) as typeof fetch;
  assert.equal(await syncTestnetPointsOnce(settings, { name: "mainnet" }, down), null);
  assert.equal(startTestnetPointsSync({ name: "testnet" }, {}), false);
  assert.equal(startTestnetPointsSync({ name: "mainnet" }, { TESTNET_POINTS_SYNC: "off" }), false);
});

test("only testnet publishes its points list", async () => {
  assert.equal(await testnetPointsExport({ name: "mainnet" }), null);
});
