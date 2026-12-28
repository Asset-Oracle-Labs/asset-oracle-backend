import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";

type Generator = typeof import("./marketProposalGenerator.js");
let generator: Generator;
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

const fredDayTemplates = () => (JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>)
  .filter((template) => template.observeFredDay === true);

test("the daily FRED markets (Treasury yields, the 10-year minus 2-year gap, inflation expectations, SOFR, VIX) are in the shared templates and parse", () => {
  const templates = fredDayTemplates();
  assert.deepEqual(templates.map((template) => (template.query as { seriesId: string }).seriesId).sort(),
    ["DGS10", "DGS2", "DGS30", "DGS3MO", "DGS5", "SOFR", "T10Y2Y", "T10YIE", "T5YIE", "VIXCLS"]);
  assert.equal(generator.parseGenerationTemplates(JSON.stringify(templates)).length, 10);
});

test("observeFredDay is refused outside a FRED template with closeAtUtc and a full-day staking cutoff", () => {
  const [template] = fredDayTemplates();
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...template, stakingCutoffMinutes: 60 }])), /observeFredDay/);
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...template, question: "Will the yield rise above {{targetValue}}%?" }])), /observeFredDay/);
});

test("a FRED day market is about the day staking closes, on Monday to Thursday only", () => {
  const read = (closesAt: string) => ({ closesAt: Date.parse(closesAt), observationAt: Date.parse(closesAt) + 86_400_000, resolvesAt: Date.parse(closesAt) + 90 * 60_000 + 86_400_000 });
  assert.deepEqual(generator.fredObservationDay(read("2027-01-05T12:00:00Z")), { date: "2027-01-05", label: "Tue 5 Jan", opens: true });
  assert.equal(generator.fredObservationDay(read("2027-01-07T12:00:00Z")).opens, true); // Thursday
  assert.equal(generator.fredObservationDay(read("2027-01-08T12:00:00Z")).opens, false); // Friday: FRED files it on Monday
  assert.equal(generator.fredObservationDay(read("2027-01-09T12:00:00Z")).opens, false); // Saturday
});

test("a FRED day market asks FRED for that one date and names it", () => {
  const times = { closesAt: Date.parse("2027-01-05T12:00:00Z"), observationAt: Date.parse("2027-01-06T12:00:00Z"), resolvesAt: Date.parse("2027-01-06T13:30:00Z") };
  const filled = generator.withFredObservationDay(
    { query: { seriesId: "DGS10" } },
    { value: 4.15, question: "Will the US 10-year Treasury yield for {{observationDay}} be higher than 4.15%?", description: "For {{observationDay}}." },
    times,
  );
  assert.deepEqual(filled.template.query, { seriesId: "DGS10", start: "2027-01-05", end: "2027-01-05" });
  assert.equal(filled.target.question, "Will the US 10-year Treasury yield for Tue 5 Jan be higher than 4.15%?");
  assert.equal(filled.target.description, "For Tue 5 Jan.");
});
