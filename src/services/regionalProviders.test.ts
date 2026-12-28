import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import {
  addDays, countFirmsRows, firmsChunks, limitReason, lineFromRecent, openMeteoDailyValues, openMeteoFallbackUrl, openMeteoUrl,
  parseUsgsCount, sumPageViews, usgsCountUrl, wikipediaUrl,
} from "./regionalProviders.js";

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

test("Open-Meteo: daily values, hourly air quality averaged per complete day, and paid hosts with a key", () => {
  assert.deepEqual(openMeteoDailyValues({ daily: { time: ["2026-12-01", "2026-12-02"], temperature_2m_max: [31.2, null] } }, "temperature_max"),
    [{ day: "2026-12-01", value: 31.2 }]);
  const hours = Array.from({ length: 24 }, (_, h) => `2026-12-01T${String(h).padStart(2, "0")}:00`);
  const air = openMeteoDailyValues({ hourly: { time: [...hours, "2026-12-02T00:00"], pm2_5: [...hours.map(() => 40), 90] } }, "pm2_5");
  assert.deepEqual(air, [{ day: "2026-12-01", value: 40 }]);
  assert.equal(openMeteoUrl("pm2_5", {}).host, "air-quality-api.open-meteo.com");
  const paid = openMeteoUrl("wave_height", { OPEN_METEO_API_KEY: "k123" });
  assert.equal(paid.host, "customer-marine-api.open-meteo.com");
  assert.equal(paid.searchParams.get("apikey"), "k123");
});

test("Open-Meteo: city heat and rain fall back to the historical-forecast host; a 429 says which limit it hit", () => {
  assert.equal(openMeteoFallbackUrl("temperature_max", {})?.host, "historical-forecast-api.open-meteo.com");
  assert.equal(openMeteoFallbackUrl("precipitation", {})?.pathname, "/v1/forecast");
  const paid = openMeteoFallbackUrl("precipitation", { OPEN_METEO_API_KEY: "k123" });
  assert.equal(paid?.host, "customer-historical-forecast-api.open-meteo.com");
  assert.equal(paid?.searchParams.get("apikey"), "k123");
  assert.equal(openMeteoFallbackUrl("pm2_5", {}), null);
  assert.equal(openMeteoFallbackUrl("wave_height", {}), null);
  assert.equal(limitReason('{"error":true,"reason":"Hourly API request limit exceeded. Please try again in the next hour."}'),
    "Hourly API request limit exceeded. Please try again in the next hour.");
  assert.equal(limitReason("Too Many Requests"), "");
});

test("FIRMS: a week is read as 5 days and then 2, never more than 5 per request", () => {
  assert.deepEqual(firmsChunks("2026-12-07", 7), [{ start: "2026-12-07", days: 5 }, { start: "2026-12-12", days: 2 }]);
  assert.deepEqual(firmsChunks("2026-12-30", 5), [{ start: "2026-12-30", days: 5 }]);
  assert.deepEqual(firmsChunks("2026-12-01", 10), [{ start: "2026-12-01", days: 5 }, { start: "2026-12-06", days: 5 }]);
  assert.deepEqual(firmsChunks("2026-12-28", 1), [{ start: "2026-12-28", days: 1 }]);
});

test("lines come from recent values, rounded, never hard-coded", () => {
  assert.equal(lineFromRecent([31, 32, 33.4], "temperature_max"), 32);
  assert.equal(lineFromRecent([0, 0, 0.2], "precipitation"), 1);
  assert.equal(lineFromRecent([1.12, 1.31, 1.2], "wave_height"), 1.2);
  assert.equal(lineFromRecent([1, 2], "temperature_max"), null);
});

test("USGS, FIRMS and Wikipedia parsing", () => {
  const url = usgsCountUrl("2026-12-01", "2026-12-07", 5, { minLatitude: -35, maxLatitude: 38, minLongitude: -26, maxLongitude: 60 });
  assert.equal(url.searchParams.get("endtime"), "2026-12-07T23:59:59");
  assert.equal(url.searchParams.get("minlatitude"), "-35");
  assert.equal(parseUsgsCount({ count: 12, maxAllowed: 20000 }), 12);
  assert.equal(parseUsgsCount({}), null);
  assert.equal(countFirmsRows("latitude,longitude,bright_ti4\n9.1,7.2,330\n9.3,7.4,340\n"), 2);
  assert.throws(() => countFirmsRows("Invalid MAP_KEY."));
  assert.deepEqual(sumPageViews({ items: [{ views: 10 }, { views: 5 }] }), { views: 15, days: 2 });
  assert.ok(wikipediaUrl("Burna_Boy", "2026-12-01", "2026-12-07").pathname.endsWith("/Burna_Boy/daily/2026120100/2026120700"));
  assert.throws(() => wikipediaUrl("bad/page", "2026-12-01", "2026-12-07"));
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("window periods: tomorrow, the rest of the month, the rest of the year, and the period before", () => {
  const now = Date.parse("2026-12-07T05:00:00Z");
  assert.deepEqual(generator.windowPeriod("day", now), { startDate: "2026-12-08", endDate: "2026-12-08" });
  assert.deepEqual(generator.windowPeriod("month", now), { startDate: "2026-12-07", endDate: "2026-12-31" });
  assert.deepEqual(generator.windowPeriod("year", now), { startDate: "2026-12-07", endDate: "2026-12-31" });
  assert.deepEqual(generator.previousPeriod({ startDate: "2026-12-07", endDate: "2026-12-13" }), { startDate: "2026-11-30", endDate: "2026-12-06" });
  const times = generator.windowMarketTimes({ closeAfterMinutes: 10080, resolveAfterMinutes: 11580 }, "2026-12-13", now)!;
  assert.equal(new Date(times.closesAt).toISOString(), "2026-12-13T23:30:00.000Z");
  assert.equal(times.resolvesAt - times.closesAt, 1500 * 60_000);
  // Fewer than 3 hours left before 23:30 UTC on the last day: no market.
  assert.equal(generator.windowMarketTimes({ closeAfterMinutes: 10080, resolveAfterMinutes: 11580 }, "2026-12-07", Date.parse("2026-12-07T21:00:00Z")), null);
});

test("every Regional template passes the generator's checks: 20 cities x 3, waves, river, quakes, fires, Wikipedia, Culture awards", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
  const regional = all.filter((template) => template.category === "Regional");
  assert.equal(regional.length, 87);
  assert.equal(generator.parseGenerationTemplates(JSON.stringify(regional)).length, 87);
  const count = (source: string) => regional.filter((template) => template.sourceId === source).length;
  assert.deepEqual([count("open-meteo"), count("usgs"), count("nasa-firms"), count("wikipedia"), count("official-release")], [63, 3, 5, 11, 5]);
  // Counts are about one whole day after staking closes (19 Dec 2026), never a week that is already under way.
  const counted = regional.filter((item) => item.sourceId !== "open-meteo" && item.sourceId !== "official-release");
  for (const template of counted) assert.equal(template.window, "day", String(template.id));
  // No line is hard-coded except "at least one" and head-to-head markets.
  for (const template of counted.filter((item) => item.targetValue !== undefined)) assert.equal(template.targetValue, 0, String(template.id));
});

test("Culture is African (owner, 28 Dec 2026): every Wikipedia and award market names its Culture tab", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
  const culture = all.filter((template) => template.category === "Regional" && (template.sourceId === "wikipedia" || template.sourceId === "official-release"));
  const tabs = new Set(["music", "awards", "screen", "reality", "football"]);
  for (const template of culture) {
    const query = template.query as { cultureTab?: string; article?: string; versusArticle?: string };
    assert.ok(tabs.has(String(query.cultureTab)), String(template.id));
  }
  // The Bitcoin and Real Madrid v Barcelona markets are gone: nothing on Culture is outside Africa.
  const pages = culture.flatMap((template) => {
    const query = template.query as { article?: string; versusArticle?: string };
    return [query.article, query.versusArticle].filter(Boolean);
  });
  for (const page of ["Bitcoin", "Real_Madrid_CF", "FC_Barcelona"]) assert.ok(!pages.includes(page), page);
  // Grammys: one market per Best African Music Performance nominee, decided by validators on the release calendar.
  const grammys = culture.filter((template) => String(template.id).startsWith("grammy-2027-african-performance-"));
  assert.equal(grammys.length, 5);
  for (const template of grammys) {
    assert.equal((template.query as { cultureTab?: string }).cultureTab, "awards");
    assert.equal((template.release as { event?: string }).event, "Grammy Awards");
  }
});
