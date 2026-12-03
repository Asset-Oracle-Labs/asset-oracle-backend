import test from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "viem";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { gasSponsorOn, sponsorDecision, sponsorSettings } = await import("./gasSponsor.js");
const { parseAllRates } = await import("./exchangeRateProvider.js");

const KEY = `0x${"0".repeat(63)}1`;

test("free gas: on for mainnet once the sponsor key is set; off on testnet unless switched on", () => {
  assert.equal(gasSponsorOn({ GAS_SPONSOR_PRIVATE_KEY: KEY }, "mainnet"), true);
  assert.equal(gasSponsorOn({}, "mainnet"), false);
  assert.equal(gasSponsorOn({ GAS_SPONSOR_PRIVATE_KEY: KEY }, "testnet"), true);
  assert.equal(gasSponsorOn({}, "testnet"), false);
  assert.equal(gasSponsorOn({ GAS_SPONSOR_PRIVATE_KEY: KEY, GAS_SPONSOR_ENABLED: "true" }, "testnet"), true);
  assert.equal(gasSponsorOn({ GAS_SPONSOR_PRIVATE_KEY: KEY, GAS_SPONSOR_ENABLED: "false" }, "mainnet"), false);
});

test("free gas goes once, to wallets with USDT and no gas, within the daily limit", () => {
  const settings = sponsorSettings({});
  assert.equal(settings.amountWei, parseEther("0.05"));
  const base = { on: true, alreadySponsored: false, rwaWei: 0n, stableUnits: 5, sponsoredToday: 0, sponsorWei: parseEther("10"), settings };
  assert.deepEqual(sponsorDecision(base), { ok: true });
  assert.deepEqual(sponsorDecision({ ...base, alreadySponsored: true }), { ok: false, reason: "already" });
  assert.deepEqual(sponsorDecision({ ...base, rwaWei: parseEther("0.01") }), { ok: false, reason: "has-gas" });
  assert.deepEqual(sponsorDecision({ ...base, stableUnits: 0.5 }), { ok: false, reason: "no-funds" });
  assert.deepEqual(sponsorDecision({ ...base, sponsoredToday: 100 }), { ok: false, reason: "daily-limit" });
  assert.deepEqual(sponsorDecision({ ...base, sponsorWei: parseEther("0.03") }), { ok: false, reason: "sponsor-empty" });
  assert.deepEqual(sponsorDecision({ ...base, on: false }), { ok: false, reason: "off" });
});

test("display rates keep only valid currency codes and positive rates", () => {
  const parsed = parseAllRates({ result: "success", base_code: "USD", time_last_update_unix: 1764720000, conversion_rates: { USD: 1, NGN: 1457.2, bad: 3, EUR: 0, GHS: "12.1" } }, "USD");
  assert.deepEqual(parsed.rates, { USD: 1, NGN: 1457.2, GHS: 12.1 });
  assert.throws(() => parseAllRates({ result: "error" }, "USD"));
  assert.throws(() => parseAllRates({ result: "success", base_code: "EUR", conversion_rates: {} }, "USD"));
});
