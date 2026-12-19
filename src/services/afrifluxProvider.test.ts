import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { completeDay, findVenueSlug, lineFromPoints, parseFlowPoints, parseVenueList, roundLine } from "./afrifluxProvider.js";
import { isDailyTemplate } from "./generationLimit.js";
import { repositoryConfigJson } from "./networkConfig.js";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
const originalDatabaseUrl = process.env.DATABASE_URL;
before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates } = await import("./marketProposalGenerator.js"));
});
after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const day = (period: string, inflow: number, wallets: number, complete = true) => ({ period, complete, inflow_usd: inflow, wallets });

test("products are found by name in AfriFlux's venue list, never hard-coded", () => {
  const venues = parseVenueList({ data: { venues: [{ slug: "quidax", name: "Quidax" }, { slug: "paj-cash", name: "Paj Cash" }, { slug: "hyper-fx", name: "Hyper FX" }] } });
  assert.equal(findVenueSlug(venues, "Quidax"), "quidax");
  assert.equal(findVenueSlug(venues, "paj cash"), "paj-cash");
  assert.equal(findVenueSlug(venues, "HyperFX"), "hyper-fx");
  assert.equal(findVenueSlug(venues, "Unknown App"), null);
});

test("the line is the product's own last 7 complete days, moved by the percentage, then rounded", () => {
  const points = [
    ...Array.from({ length: 8 }, (_, i) => day(`2026-12-0${i + 1}`, 500_000 + i * 10_000, 1_000 + i * 10)),
    day("2026-12-09", 9_999_999, 99_999, false), // today, not complete: never used
  ];
  // Days 2..8 average 540,000 → $540,000; wallets 1,040.
  assert.equal(lineFromPoints(points, "inflow_usd", "2026-12-10"), 540_000);
  assert.equal(lineFromPoints(points, "wallets", "2026-12-10"), 1_040);
  assert.equal(lineFromPoints(points, "inflow_usd", "2026-12-10", 5), 567_000);
  assert.equal(lineFromPoints(points, "inflow_usd", "2026-12-10", -5), 513_000);
  assert.equal(lineFromPoints(points.slice(0, 3), "inflow_usd", "2026-12-10"), null, "too little history");
  assert.equal(lineFromPoints([1, 2, 3, 4, 5, 6, 7].map((i) => day(`2026-12-0${i}`, 0, 0)), "inflow_usd", "2026-12-10"), null, "no activity");
  assert.equal(roundLine("inflow_usd", 1_234_567), 1_230_000);
  assert.equal(roundLine("inflow_usd", 87_654), 87_700);
});

test("a day settles only once AfriFlux marks it complete", () => {
  const points = parseFlowPoints({ data: { points: [
    { period: "2026-12-08", complete: true, inflow_usd: 4812330, wallets: 2904 },
    { period: "2026-12-09", complete: false, inflow_usd: 2116904, wallets: 1771 },
  ] } });
  assert.equal(completeDay(points, "2026-12-08").inflow_usd, 4812330);
  assert.throws(() => completeDay(points, "2026-12-09"), /not finished/);
  assert.throws(() => completeDay(points, "2026-12-10"), /no figure/);
});

test("one market a week per app (owner, 14 Dec 2026), about one whole day after staking closes (19 Dec 2026)", () => {
  const mainnet = parseGenerationTemplates(repositoryConfigJson("config/market-generation-templates.json", "mainnet")!);
  const afriflux = mainnet.filter((template) => template.sourceId === "afriflux");
  assert.deepEqual(afriflux.map((template) => template.id).sort(), ["afriflux-busha-money-in-day", "afriflux-grey-finance-money-in-day", "afriflux-monica-vs-quidax-day", "afriflux-obiex-money-in-day", "afriflux-spenda-money-in-day"]);
  for (const template of afriflux) {
    assert.equal(template.category, "Regional");
    assert.equal(template.window, "day");
    // Opens on Sundays only, so each app still costs one credit to open and one to settle a week.
    assert.equal(template.openOnLagosWeekday, 0);
    assert.equal(template.resolveAfterMinutes - template.closeAfterMinutes, 1590);
    assert.equal(isDailyTemplate(template), false);
    assert.notEqual(template.metric, "wallets");
    // The day counted comes after staking closes: it is one day, never a period already under way.
    assert.equal(template.query.startDate, template.query.endDate);
  }
  const race = afriflux.find((template) => template.metric === "inflow_lead")!;
  assert.equal(race.targetValue, 0);
  assert.equal(race.comparison, "ABOVE");
  assert.equal(race.query.versusVenue, "Quidax");
  const singles = afriflux.filter((template) => template.metric === "inflow_usd");
  assert.deepEqual(singles.map((template) => template.query.venue).sort(), ["Busha", "Grey Finance", "Obiex", "Spenda"]);
  for (const single of singles) {
    assert.equal(single.targetMode, "percent_from_spot");
    assert.equal(single.targetValue, undefined, "never a fixed line");
    assert.equal(single.query.versusVenue, undefined);
    assert.ok(single.question.includes(String(single.query.venue)), "the question names the app it is about");
  }
  const testnet = parseGenerationTemplates(repositoryConfigJson("config/market-generation-templates.json", "testnet", process.cwd(), {})!);
  assert.equal(testnet.filter((template) => template.sourceId === "afriflux").length, afriflux.length);
});

test("a weekly AfriFlux template, wallets, or a head-to-head against itself is refused", () => {
  const base = { category: "Regional", question: "Will Spenda take in more than ${{targetValue}} on {{day}}?", description: "Resolved from AfriFlux's measured stablecoin deposits into Spenda over the day.", sourceId: "afriflux", comparison: "ABOVE", currency: "USD", closeAfterMinutes: 1440, resolveAfterMinutes: 3030 };
  const parse = (extra: Record<string, unknown>) => parseGenerationTemplates(JSON.stringify([{ id: "afriflux-test", ...base, ...extra }]));
  assert.equal(parse({ metric: "inflow_usd", targetMode: "percent_from_spot", targetOffsetPercent: 0, query: { venue: "Spenda" }, window: "day", openOnLagosWeekday: 0 }).length, 1);
  // A week counted while staking is open could be all but settled before it closes.
  assert.throws(() => parse({ metric: "inflow_usd", targetMode: "percent_from_spot", targetOffsetPercent: 0, query: { venue: "Spenda" }, window: "week" }));
  assert.throws(() => parse({ metric: "inflow_usd", targetMode: "percent_from_spot", targetOffsetPercent: 0, query: { venue: "Spenda" }, dateOffsetDays: 1, closeAtUtc: "23:30", closeAfterMinutes: 1080, resolveAfterMinutes: 2640 }));
  assert.throws(() => parse({ metric: "inflow_usd", targetMode: "percent_from_spot", targetOffsetPercent: 0, query: { venue: "Spenda" }, window: "month" }));
  assert.throws(() => parse({ metric: "wallets", targetMode: "percent_from_spot", targetOffsetPercent: 0, query: { venue: "Spenda" }, window: "day" }));
  assert.throws(() => parse({ metric: "inflow_lead", targetValue: 0, query: { venue: "Spenda", versusVenue: "spenda" }, window: "day" }));
});

test("a week's total counts only when AfriFlux has finished every day", async () => {
  const { periodTotal, daysBetween, allDaysComplete, lastPublishedDay } = await import("./afrifluxProvider.js");
  assert.deepEqual(daysBetween("2026-12-30", "2027-01-02"), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  const days = daysBetween("2026-12-01", "2026-12-07");
  const points = parseFlowPoints({ data: { points: days.map((period) => ({ period, complete: true, inflow_usd: 100_000, wallets: 300 })) } });
  assert.equal(allDaysComplete(points, "2026-12-01", "2026-12-07"), true);
  assert.equal(periodTotal(points, "inflow_usd", "2026-12-01", "2026-12-07"), 700_000);
  assert.equal(periodTotal(points, "inflow_usd", "2026-12-01", "2026-12-08"), null, "a missing day");
  const partial = parseFlowPoints({ data: { points: days.map((period, index) => ({ period, complete: index < 6, inflow_usd: 100_000, wallets: 300 })) } });
  assert.equal(periodTotal(partial, "inflow_usd", "2026-12-01", "2026-12-07"), null, "an unfinished day");
  // AfriFlux finishes a day at about 05:36 UTC: before 06:00 the latest week ends the day before yesterday.
  assert.equal(lastPublishedDay("2026-12-14", Date.parse("2026-12-14T05:00:00Z")), "2026-12-12");
  assert.equal(lastPublishedDay("2026-12-14", Date.parse("2026-12-14T06:30:00Z")), "2026-12-13");
});

test("small products get no market, since one player could move their figure (deep audit D1)", async () => {
  const { bigEnoughForMarket, afrifluxMinimumSize, DEFAULT_MIN_DAILY_INFLOW_USD, DEFAULT_MIN_DAILY_WALLETS } = await import("./afrifluxProvider.js");
  const week = (inflow: number, wallets: number) => Array.from({ length: 7 }, (_, i) => day(`2026-12-0${i + 1}`, inflow, wallets));
  const minimum = { inflowUsd: 100_000, wallets: 200 };
  assert.equal(bigEnoughForMarket(week(500_000, 1_000), "2026-12-08", minimum), true);
  assert.equal(bigEnoughForMarket(week(20_000, 1_000), "2026-12-08", minimum), false);
  assert.equal(bigEnoughForMarket(week(500_000, 40), "2026-12-08", minimum), false);
  // Too few complete days: no market either.
  assert.equal(bigEnoughForMarket(week(500_000, 1_000).slice(0, 3), "2026-12-08", minimum), false);
  assert.deepEqual(afrifluxMinimumSize({}), { inflowUsd: DEFAULT_MIN_DAILY_INFLOW_USD, wallets: DEFAULT_MIN_DAILY_WALLETS });
  assert.deepEqual(afrifluxMinimumSize({ AFRIFLUX_MIN_DAILY_INFLOW_USD: "50000", AFRIFLUX_MIN_DAILY_WALLETS: "0" }), { inflowUsd: 50_000, wallets: 0 });
});
