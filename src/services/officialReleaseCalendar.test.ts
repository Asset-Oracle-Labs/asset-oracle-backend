import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { FRED_CHALLENGE_PERIOD_SECONDS, challengePeriodSecondsFor, isAcceptedChallengePeriod } from "./publicationVerification.js";
import { loadReleaseCalendar, nextRelease, parseReleaseCalendar } from "./officialReleaseCalendar.js";

let generator: typeof import("./marketProposalGenerator.js");
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  generator = await import("./marketProposalGenerator.js");
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const entry = (overrides: Record<string, unknown> = {}) => ({
  event: "FOMC rate decision",
  at: "2027-01-27T19:00:00Z",
  period: "January 2027",
  observationDate: "2027-01-28",
  source: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
  ...overrides,
});

test("the repository's release calendar loads, sorted, with FOMC and GDP entries", () => {
  const calendar = loadReleaseCalendar();
  assert.ok(calendar.length >= 8);
  assert.ok(calendar.every((item, index) => index === 0 || calendar[index - 1].at <= item.at));
  assert.ok(calendar.some((item) => item.event === "FOMC rate decision"));
  assert.ok(calendar.some((item) => item.event === "US GDP advance estimate"));
  // The October 2027 meeting makes no policy decision, so it has no entry.
  assert.equal(calendar.some((item) => item.event === "FOMC rate decision" && item.period.startsWith("October 2027")), false);
});

test("a bad entry stops the whole calendar: no https source, local time, duplicate", () => {
  assert.throws(() => parseReleaseCalendar(JSON.stringify([entry({ source: "http://example.com" })])), /https/);
  assert.throws(() => parseReleaseCalendar(JSON.stringify([entry({ at: "2027-01-27T14:00:00-05:00" })])), /UTC/);
  assert.throws(() => parseReleaseCalendar(JSON.stringify([entry(), entry()])), /Duplicate/);
  assert.throws(() => parseReleaseCalendar(JSON.stringify([entry({ extra: true })])), /Unrecognized|extra/i);
});

test("next release: more than an hour away and inside the look-ahead", () => {
  const calendar = parseReleaseCalendar(JSON.stringify([
    entry(),
    entry({ at: "2027-03-17T18:00:00Z", period: "March 2027", observationDate: "2027-03-18" }),
  ]));
  const jan = Date.parse("2027-01-27T19:00:00Z");
  assert.equal(nextRelease(calendar, "FOMC rate decision", jan - 3 * 86_400_000, 14 * 86_400_000)?.period, "January 2027");
  assert.equal(nextRelease(calendar, "FOMC rate decision", jan - 30 * 60_000, 60 * 86_400_000)?.period, "March 2027");
  assert.equal(nextRelease(calendar, "FOMC rate decision", jan - 30 * 86_400_000, 14 * 86_400_000), null);
  assert.equal(nextRelease(calendar, "Unknown", jan - 86_400_000, 14 * 86_400_000), null);
});

test("the FOMC and GDP templates parse; official releases must read FRED with a series", () => {
  const raw = (id: string) => (JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>)
    .find((template) => template.id === id)!;
  const parsed = generator.parseGenerationTemplates(JSON.stringify([raw("fred-fomc-rate-cut"), raw("fred-us-gdp-advance")]));
  assert.equal(parsed.length, 2);
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...raw("fred-us-gdp-advance"), sourceId: "bls", query: { seriesId: "X", blsMeasure: "level" } }])), /FRED source/);
  const late = { ...raw("fred-fomc-rate-cut"), release: { calendar: "official", event: "FOMC rate decision", observeAfterMinutes: 1400 } };
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([late])));
});

test("FRED markets get a 24-hour validator window; the night rule can extend it to 11:00 Lagos", () => {
  assert.equal(challengePeriodSecondsFor("fred"), FRED_CHALLENGE_PERIOD_SECONDS);
  assert.equal(isAcceptedChallengePeriod(FRED_CHALLENGE_PERIOD_SECONDS, null), true);
  // FOMC in winter: closes 18:50 UTC (19:50 Lagos); 24 hours later is still daytime, so no change.
  const winterClose = Date.parse("2027-01-27T18:50:00Z") / 1000;
  assert.equal(challengePeriodSecondsFor("fred", winterClose), FRED_CHALLENGE_PERIOD_SECONDS);
  // A market closing at 21:30 UTC (22:30 Lagos) would end at night, so it waits until 11:00 the day after.
  const lateClose = Date.parse("2027-01-27T21:30:00Z") / 1000;
  const period = challengePeriodSecondsFor("fred", lateClose);
  assert.equal(new Date((lateClose + period) * 1000).toISOString(), "2027-01-29T10:00:00.000Z");
  assert.equal(isAcceptedChallengePeriod(period, lateClose), true);
});

test("Regional release templates are validator-decided YES/NO questions on the calendar", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
  const regional = all.filter((template) => template.sourceId === "official-release");
  assert.deepEqual(regional.map((template) => template.id).sort(),
    ["cbn-mpc-rate-cut", "gh-inflation-higher", "ke-inflation-higher", "ng-inflation-higher", "za-inflation-higher"]);
  const parsed = generator.parseGenerationTemplates(JSON.stringify(regional));
  assert.equal(parsed.length, 5);
  for (const template of parsed) assert.equal(template.category, "Regional");
  const cbn = regional.find((template) => template.id === "cbn-mpc-rate-cut")!;
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...cbn, comparison: "ABOVE" }])), /market-outcome/);
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...cbn, sourceId: "gdelt" }])), /validator-decided|FRED/);
});

test("validator-decided sources: no provider, 24-hour window", async () => {
  const { isValidatorDecidedSource } = await import("./validatorDecided.js");
  assert.equal(isValidatorDecidedSource("official-release"), true);
  assert.equal(isValidatorDecidedSource(" Human-Validation "), true);
  assert.equal(isValidatorDecidedSource("fred"), false);
  assert.equal(challengePeriodSecondsFor("official-release"), FRED_CHALLENGE_PERIOD_SECONDS);
});
