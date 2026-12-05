import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

let readings: typeof import("./regionalReadings.js");
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalFetch = globalThis.fetch;

before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  readings = await import("./regionalReadings.js");
});

after(() => {
  globalThis.fetch = originalFetch;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const now = Date.parse("2026-12-05T12:00:00Z");

test("rain cards read the forecast amount and chance for the market's day", async () => {
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    const body = url.includes("precipitation_probability_max")
      ? { daily: { time: ["2026-12-06"], precipitation_probability_max: [80] } }
      : { daily: { time: ["2026-12-06"], precipitation_sum: [7.2] } };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const reading = await readings.readRegional({ resolutionRule: { sourceId: "open-meteo", comparison: "ABOVE", targetValue: 5,
    query: { kind: "precipitation", latitude: 6.5, longitude: 3.4, startDate: "2026-12-06", endDate: "2026-12-06" } } }, now);
  assert.equal(reading?.value, 7.2);
  assert.equal(reading?.chance, 80);
  assert.equal(reading?.line, 5);
});

test("quake cards count from the window start to today, never past its end", async () => {
  let asked = "";
  globalThis.fetch = (async (input: string | URL) => { asked = String(input); return new Response(JSON.stringify({ count: 3 }), { status: 200 }); }) as typeof fetch;
  const reading = await readings.readRegional({ resolutionRule: { sourceId: "usgs", comparison: "ABOVE", targetValue: 5,
    query: { startDate: "2026-12-03", endDate: "2026-12-09", minMagnitude: 6 } } }, now);
  assert.equal(reading?.value, 3);
  assert.equal(reading?.endDate, "2026-12-09");
  assert.match(asked, /endtime=2026-12-05T23/);
});

test("a reading that fails shows as no value instead of an error", async () => {
  globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
  const reading = await readings.readRegional({ resolutionRule: { sourceId: "open-meteo", comparison: "ABOVE", targetValue: 34,
    query: { kind: "temperature_max", latitude: 12, longitude: 8.5, startDate: "2026-12-06", endDate: "2026-12-06" } } }, now);
  assert.equal(reading?.value, null);
});
