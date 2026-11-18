import { strict as assert } from "node:assert";
import test from "node:test";
import { MAINNET_STAKING_CUTOFF_MINUTES, resolveFixtureTimes, resolveMarketTimes, withStakingCutoff } from "./marketProposalGenerator.js";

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
