import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { botOk, jobLate } = await import("./publicStatus.js");
const { median } = await import("./validatorProfiles.js");
const { feeTotals } = await import("./treasuryFees.js");

test("status: a job is late without a recent success; the bot is fine only when every job is ok and on time", () => {
  const now = Date.UTC(2026, 11, 5, 12);
  assert.equal(jobLate(null, now), true);
  assert.equal(jobLate(new Date(now - 10 * 60_000), now), false);
  assert.equal(jobLate(new Date(now - 60 * 60_000), now), true);
  assert.equal(jobLate(new Date(now - 20 * 3_600_000), now, 26 * 3_600_000), false);
  assert.equal(botOk([]), null);
  assert.equal(botOk([{ ok: true, late: false }, { ok: true, late: false }]), true);
  assert.equal(botOk([{ ok: true, late: false }, { ok: false, late: false }]), false);
  assert.equal(botOk([{ ok: true, late: true }]), false);
});

test("validator speed uses the median", () => {
  assert.equal(median([]), null);
  assert.equal(median([30, 10, 20]), 20);
  assert.equal(median([10, 20, 30, 40]), 25);
});

test("fee totals split trading and settlement fees between treasury and validators", () => {
  const totals = feeTotals([
    { market_id: "1", kind: "TRADING", to_treasury: "100", to_validators: "0" },
    { market_id: "1", kind: "SETTLEMENT", to_treasury: "60", to_validators: "40" },
    { market_id: "2", kind: "TRADING", to_treasury: "5", to_validators: "0" },
  ]);
  assert.deepEqual(totals, { trading: "105", settlementToValidators: "40", settlementToTreasury: "60", toTreasury: "165", total: "205", markets: 2 });
});
