import { strict as assert } from "node:assert";
import test from "node:test";
import { footballDataMatch, footballDataMatchesBetween } from "./footballDataProvider.js";

test("football-data requests are validated before the API key is checked", () => {
  assert.throws(() => footballDataMatch(0), /Invalid football-data match ID/);
  assert.throws(() => footballDataMatch(1.5), /Invalid football-data match ID/);
  assert.throws(() => footballDataMatchesBetween([], "2026-11-20", "2026-11-22"), /Invalid football-data competition list/);
  assert.throws(() => footballDataMatchesBetween(["XX"], "2026-11-20", "2026-11-22"), /Invalid football-data competition list/);
  assert.throws(() => footballDataMatchesBetween(["PL"], "2026-11-23", "2026-11-22"), /Invalid football-data date range/);
  assert.throws(() => footballDataMatchesBetween(["PL"], "not-a-date", "2026-11-22"), /Invalid football-data date range/);
});

test("a valid football-data request without a key fails closed", async () => {
  const original = process.env.FOOTBALL_DATA_API_KEY;
  delete process.env.FOOTBALL_DATA_API_KEY;
  try {
    await assert.rejects(footballDataMatch(123), /FOOTBALL_DATA_API_KEY is required/);
    await assert.rejects(footballDataMatchesBetween(["PL", "PD"], "2026-11-20", "2026-11-22"), /FOOTBALL_DATA_API_KEY is required/);
  } finally {
    if (original !== undefined) process.env.FOOTBALL_DATA_API_KEY = original;
  }
});
