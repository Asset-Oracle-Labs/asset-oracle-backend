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

test("FRED markets wait 1 hour after the vote like every new market; 24 hours stays accepted for older ones", () => {
  assert.equal(challengePeriodSecondsFor("fred"), 3600);
  assert.equal(challengePeriodSecondsFor("fred", Date.parse("2027-01-27T21:30:00Z") / 1000), 3600);
  assert.equal(isAcceptedChallengePeriod(FRED_CHALLENGE_PERIOD_SECONDS, null), true);
});

test("no Regional release templates; the owner's African Economics releases are validator-decided with a source link (22 Dec 2026)", () => {
  for (const file of ["config/market-generation-templates.json", "config/market-generation-templates.mainnet-extra.json"]) {
    const all = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
    const official = all.filter((template) => template.sourceId === "official-release");
    for (const template of official) {
      // Wealth (RWA): weekly net-worth markets on Forbes; Culture award winners (Regional, 28 Dec 2026); everything
      // else is an Economics release.
      const id = String(template.id);
      assert.equal(template.category, id.startsWith("wealth-") ? "RWA" : id.startsWith("grammy-") ? "Regional" : "Economics", id);
      assert.match(String((template.query as { officialUrl?: string }).officialUrl), /^https:\/\//, String(template.id));
    }
    // CoinMarketCap RWA (owner, 28 Dec 2026): tokenised stocks, gold and a treasury category, in the shared list only.
    assert.equal(all.filter((template) => template.sourceId === "coinmarketcap-rwa").length, file.includes("mainnet-extra") ? 0 : 8, file);
  }
  const extra = JSON.parse(readFileSync("config/market-generation-templates.mainnet-extra.json", "utf8")) as Array<Record<string, unknown>>;
  assert.deepEqual(extra.filter((template) => template.sourceId === "official-release").map((template) => template.id).sort(),
    ["boe-rate-hold", "bog-rate-hold", "cbk-rate-hold", "cbn-mpc-rate-hold", "ea-inflation-higher", "ecb-rate-hold", "gss-gh-inflation-higher", "ke-tbill-91-day-higher",
      "knbs-ke-inflation-higher", "nbs-ng-gdp-growth-higher", "nbs-ng-inflation-higher", "ng-tbill-364-day-higher", "sarb-mpc-rate-cut",
      "statssa-za-gdp-growth", "statssa-za-inflation-higher", "statssa-za-unemployment-higher", "uk-gdp-growth", "uk-inflation-higher",
      "uk-unemployment-higher"]);
});

test("validator-decided sources: no provider, 1-hour wait after the vote", async () => {
  const { isValidatorDecidedSource } = await import("./validatorDecided.js");
  assert.equal(isValidatorDecidedSource("official-release"), true);
  assert.equal(isValidatorDecidedSource(" Human-Validation "), true);
  assert.equal(isValidatorDecidedSource("fred"), false);
  assert.equal(challengePeriodSecondsFor("official-release"), 3600);
});
