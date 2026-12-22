import { strict as assert } from "node:assert";
import { test } from "node:test";
import { pickTopTrending, type TrendingCandidate } from "./topTrendingMarket.js";

const now = Date.UTC(2026, 11, 22, 7, 0);
const market = (id: string, stakes: number, amount: number, extra: Partial<TrendingCandidate> = {}): TrendingCandidate => ({
  market_id: id, stakes, yes_total: String(amount), no_total: "0", outcome: null, closes_at: "2026-12-31T23:30:00.000Z", ...extra,
});

test("the top trending market is the open market with the most stakes (owner, 22 Dec 2026)", () => {
  assert.equal(pickTopTrending([market("1", 3, 900), market("2", 19, 100), market("3", 12, 5000)], now)?.market_id, "2");
});

test("a tie on stakes goes to the most staked in total, then the soonest close", () => {
  const tie = [market("1", 5, 100), { ...market("2", 5, 60), no_total: "60" }, market("3", 5, 300)];
  assert.equal(pickTopTrending(tie, now)?.market_id, "3");
  const sameAmount = [market("1", 5, 300), market("2", 5, 300, { closes_at: "2026-12-25T12:00:00.000Z" })];
  assert.equal(pickTopTrending(sameAmount, now)?.market_id, "2");
});

test("only markets still open for an hour, not settled, with at least one stake", () => {
  const markets = [
    market("closing", 50, 1, { closes_at: new Date(now + 30 * 60_000).toISOString() }),
    market("settled", 40, 1, { outcome: 1 }),
    market("closed", 30, 1, { closes_at: "2026-12-21T00:00:00.000Z" }),
    market("open", 2, 1),
  ];
  assert.equal(pickTopTrending(markets, now)?.market_id, "open");
  assert.equal(pickTopTrending([market("none", 0, 0)], now), null);
  assert.equal(pickTopTrending([], now), null);
});
