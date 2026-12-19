import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { imfMarketValue } from "./economicsData.js";
import { extractMetricValue, isSupportedMetric } from "./marketEvidenceMetrics.js";
import { selectProvidersForMarket } from "./marketProviderRouter.js";
import { RELEASE_EVENTS } from "./officialReleaseCalendar.js";
import { checkReleaseSubmission } from "./releaseSubmissionRules.js";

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

const imfAnswer = { values: { NGDP_RPCH: { NGA: { "2026": 3.873, "2027": 4.04 } } } };

test("an IMF outlook market reads one country's figure for its year, rounded to one decimal", () => {
  assert.equal(imfMarketValue(imfAnswer, "NGDP_RPCH", "NGA", 2026), 3.9);
  assert.equal(imfMarketValue(imfAnswer, "NGDP_RPCH", "NGA", 2027), 4);
  assert.equal(imfMarketValue(imfAnswer, "NGDP_RPCH", "NGA", 2028), null);
  assert.equal(imfMarketValue({ values: { NGDP_RPCH: { NGA: { "2027": -1.26 } } } }, "NGDP_RPCH", "NGA", 2027), -1.3);
  assert.equal(isSupportedMetric("imf", "year_value"), true);
  assert.equal(extractMetricValue("imf", imfAnswer, "year_value", { indicator: "NGDP_RPCH", country: "NGA", year: 2027 }), 4);
});

test("IMF is an Economics provider and the World Economic Outlook is an owner-only calendar event on imf.org", () => {
  assert.deepEqual(selectProvidersForMarket({ category: "Economics", sourceId: "imf" }), ["imf"]);
  assert.deepEqual(RELEASE_EVENTS["IMF World Economic Outlook"], { hosts: ["imf.org"], regional: false, observationIsReleaseDay: false });
  const now = Date.parse("2027-02-20T00:00:00Z");
  const entry = {
    event: "IMF World Economic Outlook", at: "2027-04-14T13:30:00Z", period: "April 2027", observationDate: "2027-01-01",
    source: "https://www.imf.org/en/Publications/WEO",
  };
  assert.equal(checkReleaseSubmission(entry, { isOwner: true, now }).ok, true);
  assert.equal(checkReleaseSubmission(entry, { isOwner: false, now }).ok, false);
  assert.equal(checkReleaseSubmission({ ...entry, source: "https://example.com/weo" }, { isOwner: true, now }).ok, false);
});

test("the IMF outlook templates (growth and inflation for Nigeria, Ghana, Kenya, South Africa) parse", () => {
  const templates = (JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>)
    .filter((template) => template.sourceId === "imf");
  assert.equal(templates.length, 8);
  assert.equal(generator.parseGenerationTemplates(JSON.stringify(templates)).length, 8);
  const [first] = templates;
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...first, question: "Will the IMF's {{period}} outlook be above {{targetValue}}%?" }])), /IMF templates/);
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...first, release: undefined }])), /IMF templates/);
});

test("an IMF outlook entry is about the year of its observation date", () => {
  assert.equal(generator.imfYearOf({ observationDate: "2027-01-01" }), 2027);
});
