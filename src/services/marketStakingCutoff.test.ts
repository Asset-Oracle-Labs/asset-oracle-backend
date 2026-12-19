import { strict as assert } from "node:assert";
import test, { before } from "node:test";

type Generator = typeof import("./marketProposalGenerator.js");
let MAINNET_STAKING_CUTOFF_MINUTES: Generator["MAINNET_STAKING_CUTOFF_MINUTES"];
let resolveFixtureTimes: Generator["resolveFixtureTimes"];
let resolveMarketTimes: Generator["resolveMarketTimes"];
let withStakingCutoff: Generator["withStakingCutoff"];

before(async () => {
  // The generator imports the database module, but these tests never connect to it.
  const original = process.env.DATABASE_URL;
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ MAINNET_STAKING_CUTOFF_MINUTES, resolveFixtureTimes, resolveMarketTimes, withStakingCutoff } = await import("./marketProposalGenerator.js"));
  if (original === undefined) delete process.env.DATABASE_URL;
});

const NOW = Date.UTC(2026, 10, 20, 5, 0, 0);

test("mainnet stops staking an hour before the value is read", () => {
  const times = resolveMarketTimes({ closeAfterMinutes: 780, resolveAfterMinutes: 795, closeAtUtc: "18:00" }, NOW)!;
  const cut = withStakingCutoff(times, "mainnet");
  assert.equal(MAINNET_STAKING_CUTOFF_MINUTES, 60);
  assert.equal(cut.observationAt, Date.UTC(2026, 10, 20, 18, 0, 0));
  assert.equal(cut.closesAt, Date.UTC(2026, 10, 20, 17, 0, 0));
  assert.equal(cut.resolvesAt, times.resolvesAt); // evidence is still prepared 15 minutes after the reading
  // Validators keep a 3-hour window from the on-chain close, which now ends 2 hours after the reading.
  assert.ok(cut.closesAt + 3 * 3_600_000 > cut.resolvesAt);
});

test("testnet keeps its current times", () => {
  const times = resolveMarketTimes({ closeAfterMinutes: 360, resolveAfterMinutes: 375 }, NOW)!;
  assert.deepEqual(withStakingCutoff(times, "testnet"), times);
});

test("match markets already close before kickoff and are unchanged", () => {
  const times = resolveFixtureTimes(NOW + 24 * 3_600_000, {
    closeMinutesBeforeKickoff: 5, observeMinutesAfterKickoff: 115, resolveMinutesAfterKickoff: 130,
  } as Parameters<typeof resolveFixtureTimes>[1]);
  assert.deepEqual(withStakingCutoff(times, "mainnet"), times);
});

test("every network: a template's own cutoff stops staking well before the reading (19 Dec 2026)", () => {
  const times = resolveMarketTimes({ closeAfterMinutes: 1440, resolveAfterMinutes: 1455 }, NOW)!;
  const cut = withStakingCutoff(times, "testnet", MAINNET_STAKING_CUTOFF_MINUTES, 720);
  assert.equal(cut.observationAt, NOW + 1440 * 60_000);
  assert.equal(cut.closesAt, NOW + 720 * 60_000);
  assert.equal(cut.resolvesAt, times.resolvesAt);
  // Mainnet takes the longer of its hour and the template's cutoff.
  assert.equal(withStakingCutoff(times, "mainnet", MAINNET_STAKING_CUTOFF_MINUTES, 720).closesAt, NOW + 720 * 60_000);
  assert.equal(withStakingCutoff(times, "mainnet", MAINNET_STAKING_CUTOFF_MINUTES, 30).closesAt, NOW + 1380 * 60_000);
});
