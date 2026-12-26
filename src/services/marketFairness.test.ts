import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { repositoryConfigJson } from "./networkConfig.js";

/**
 * 19 Dec 2026 (owner): some markets were decided while people could still stake (a Pulse of 46 against a fixed line of
 * 30, earthquakes counted over a week already under way), so a late staker could pick the winning side for sure. Every
 * market in the repository must stop taking stakes before anything that decides it happens.
 */
let generator: typeof import("./marketProposalGenerator.js");
const originalDatabaseUrl = process.env.DATABASE_URL;
before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  generator = await import("./marketProposalGenerator.js");
});
after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const COUNT_SOURCES = new Set(["usgs", "nasa-firms", "wikipedia", "afriflux"]);

for (const network of ["testnet", "mainnet"] as const) {
  test(`${network}: no market can be settled while staking is open`, () => {
    const templates = generator.parseGenerationTemplates(repositoryConfigJson("config/market-generation-templates.json", network, process.cwd(), {})!);
    assert.ok(templates.length > 150);
    for (const template of templates) {
      const id = template.id;
      const cutoff = template.stakingCutoffMinutes ?? 0;
      // Matches close before kickoff, releases before they are published, weather and counts the night before their day.
      const closesBeforeItStarts = template.fixtures !== undefined || template.release !== undefined
        || template.sourceId === "open-meteo" || template.window === "day";
      if (COUNT_SOURCES.has(template.sourceId)) assert.equal(template.window, "day", id);
      if (generator.readsOverLastDay(template.metric)) assert.ok(cutoff >= 1440, `${id}: its 24 hours must all come after staking`);
      assert.equal(generator.readsOverLastWeek(template.metric), false, id);
      if (!closesBeforeItStarts) {
        // A value read at a moment: staking stops at least 12 hours before it, a whole day for anything longer.
        assert.ok(cutoff >= 720, `${id}: staking must close at least 12 hours before the reading`);
        if (template.closeAfterMinutes > 2880 || template.window !== undefined) assert.equal(cutoff, 1440, id);
      }
      // A level read at the close needs a line from the value when the market opens, never a fixed number.
      if (template.metric === "chain_pulse") assert.equal(template.targetMode, "percent_from_spot", id);
    }
  });

  test(`${network}: questions are short and say when the value is read`, () => {
    const templates = generator.parseGenerationTemplates(repositoryConfigJson("config/market-generation-templates.json", network, process.cwd(), {})!);
    for (const template of templates) {
      assert.ok(template.question.length <= 100, `${template.id}: ${template.question.length} characters`);
      assert.ok(!/at resolution|this week|next 24 hours/i.test(template.question), `${template.id}: ${template.question}`);
    }
  });
}

test("one-day count lines: whole numbers, 3 significant figures, at least 1 for \"at least\"", () => {
  assert.equal(generator.dailyCountLine(0.3, "AT_LEAST"), 1);
  assert.equal(generator.dailyCountLine(0.3, "ABOVE"), 0);
  assert.equal(generator.dailyCountLine(4.4, "ABOVE"), 4);
  assert.equal(generator.dailyCountLine(31_842.6, "ABOVE"), 31_800);
  assert.equal(generator.dailyCountLine(Number.NaN, "AT_LEAST"), 1);
  // The line averages 7 whole days up to yesterday: the market opens the day before its day.
  assert.deepEqual(generator.lineWeekBefore("2026-12-20"), { startDate: "2026-12-12", endDate: "2026-12-18" });
});

test("a one-day count market stops staking at 23:30 UTC the night before its day", () => {
  const times = generator.dayWindowTimes({ closeAfterMinutes: 1440, resolveAfterMinutes: 3030 }, "2026-12-20", Date.parse("2026-12-19T06:00:00Z"))!;
  assert.equal(new Date(times.closesAt).toISOString(), "2026-12-19T23:30:00.000Z");
  assert.equal(new Date(times.resolvesAt).toISOString(), "2026-12-21T02:00:00.000Z");
  // Less than 3 hours before 23:30: no market that day.
  assert.equal(generator.dayWindowTimes({ closeAfterMinutes: 1440, resolveAfterMinutes: 3030 }, "2026-12-20", Date.parse("2026-12-19T21:00:00Z")), null);
});

test("questions name the reading time and the day in short UTC form", () => {
  const closesAt = Date.parse("2026-12-19T18:00:00Z");
  const observationAt = Date.parse("2026-12-20T06:00:00Z");
  assert.equal(generator.applyTimesToText("Will Bitcoin be above $53,000 at {{readAt}}?", { closesAt, observationAt, resolvesAt: observationAt + 900_000 }),
    "Will Bitcoin be above $53,000 at 20 Dec, 06:00 UTC?");
  assert.equal(generator.applyTimesToText("Staking closes at {{stakingClosesAt}}.", { closesAt, resolvesAt: closesAt + 900_000 }), "Staking closes at 19 Dec, 18:00 UTC.");
  assert.equal(generator.shortUtcDay("2026-12-20"), "Sun 20 Dec");
  assert.equal(generator.lagosWeekday(Date.parse("2026-12-19T23:30:00Z")), 0, "Saturday 23:30 UTC is Sunday in Lagos");
});

test("figures over the last day or week are recognised", () => {
  for (const metric of ["market_data.average_price_24h.usd", "market_data.total_volume.usd", "volume_change_24h_pct", "whale_trades_24h", "nft_mints_24h", "transfers_24h"]) {
    assert.equal(generator.readsOverLastDay(metric), true, metric);
  }
  for (const metric of ["market_data.current_price.usd", "chain_pulse", "count", "rate"]) assert.equal(generator.readsOverLastDay(metric), false, metric);
  assert.equal(generator.readsOverLastWeek("nft_mints_7d"), true);
  assert.equal(generator.readsOverLastWeek("nft_mints_24h"), false);
});
