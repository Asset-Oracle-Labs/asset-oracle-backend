import { strict as assert } from "node:assert";
import test from "node:test";
import { nbaGame, nbaGamesOnDate } from "./nbaProvider.js";

test("api-nba requests are validated before the API key is checked", () => {
  assert.throws(() => nbaGame(0), /Invalid api-nba game ID/);
  assert.throws(() => nbaGame(1.5), /Invalid api-nba game ID/);
  assert.throws(() => nbaGamesOnDate("2026-13-40"), /Invalid api-nba date/);
  assert.throws(() => nbaGamesOnDate("tomorrow"), /Invalid api-nba date/);
});
