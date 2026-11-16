import assert from "node:assert/strict";
import test from "node:test";
import { parseExchangeRate } from "./exchangeRateProvider.js";

const NOW = Date.UTC(2026, 10, 16, 6, 0, 0);
const body = (overrides: Record<string, unknown> = {}) => ({
  result: "success",
  base_code: "USD",
  time_last_update_unix: NOW / 1000 - 3600,
  conversion_rates: { USD: 1, NGN: 1520.5, GHS: 10.9 },
  ...overrides,
});

test("parseExchangeRate reads one pair and the provider's update time", () => {
  const reading = parseExchangeRate(body(), "USD", "NGN", NOW);
  assert.equal(reading.rate, 1520.5);
  assert.equal(reading.base_code, "USD");
  assert.equal(reading.quote_code, "NGN");
  assert.equal(reading.provider_last_update, new Date(NOW - 3600_000).toISOString());
});

test("parseExchangeRate rejects errors, missing currencies and bad rates", () => {
  assert.throws(() => parseExchangeRate({ result: "error", "error-type": "quota-reached" }, "USD", "NGN", NOW), /quota-reached/);
  assert.throws(() => parseExchangeRate(null, "USD", "NGN", NOW));
  assert.throws(() => parseExchangeRate(body(), "USD", "ZZZ", NOW), /no usable rate/);
  assert.throws(() => parseExchangeRate(body({ conversion_rates: { NGN: 0 } }), "USD", "NGN", NOW));
  assert.throws(() => parseExchangeRate(body({ base_code: "EUR" }), "USD", "NGN", NOW), /different base/);
});

test("parseExchangeRate rejects readings older than 36 hours", () => {
  assert.throws(() => parseExchangeRate(body({ time_last_update_unix: NOW / 1000 - 40 * 3600 }), "USD", "NGN", NOW), /older than 36 hours/);
});
