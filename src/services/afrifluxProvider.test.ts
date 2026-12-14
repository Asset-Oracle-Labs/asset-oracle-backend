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

test("mainnet: two markets a day for each of the 10 chosen products, Regional, outside the daily rotation; none on testnet", () => {
  const mainnet = parseGenerationTemplates(repositoryConfigJson("config/market-generation-templates.json", "mainnet")!);
  const afriflux = mainnet.filter((template) => template.sourceId === "afriflux");
  assert.equal(afriflux.length, 20);
  const venues = new Set(afriflux.map((template) => String(template.query.venue)));
  assert.deepEqual([...venues].sort(), ["Azza", "Busha", "Flutterwave", "HyperFX", "Luno", "Monica", "Quidax", "Raenest", "Roqqu", "Spenda"]);
  for (const template of afriflux) {
    assert.equal(template.category, "Regional");
    assert.equal(template.targetMode, "percent_from_spot");
    assert.equal(template.targetValue, undefined, "never a fixed line");
    assert.equal(isDailyTemplate(template), false);
  }
  const testnet = parseGenerationTemplates(repositoryConfigJson("config/market-generation-templates.json", "testnet", process.cwd(), {})!);
  assert.equal(testnet.filter((template) => template.sourceId === "afriflux").length, afriflux.length);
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
