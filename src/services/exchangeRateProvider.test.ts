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

test("Frankfurter second source: coverage, parsing and the 1% agreement rule", async () => {
  const { frankfurterCovers, parseFrankfurterRate, ratesAgree } = await import("./exchangeRateProvider.js");
  assert.equal(frankfurterCovers("EUR", "USD"), true);
  assert.equal(frankfurterCovers("USD", "ZAR"), true);
  assert.equal(frankfurterCovers("USD", "NGN"), false);
  assert.equal(parseFrankfurterRate({ base: "EUR", date: "2026-12-03", rates: { USD: 1.0832 } }, "EUR", "USD"), 1.0832);
  assert.equal(parseFrankfurterRate({ base: "USD", rates: { USD: 1 } }, "EUR", "USD"), null);
  assert.equal(parseFrankfurterRate({ base: "EUR", rates: { USD: "x" } }, "EUR", "USD"), null);
  assert.equal(ratesAgree(1.08, 1.085), true);
  assert.equal(ratesAgree(18.0, 18.3), false);
  assert.equal(ratesAgree(0, 1), false);
});
