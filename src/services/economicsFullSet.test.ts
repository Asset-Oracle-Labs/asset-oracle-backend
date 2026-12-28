import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { parseGenerationTemplates } = await import("./marketProposalGenerator.js");
const { repositoryConfigJson } = await import("./networkConfig.js");
const { loadReleaseCalendar, RELEASE_EVENTS, isOfficialSource } = await import("./officialReleaseCalendar.js");
const { TEMPLATES_FILE } = await import("./currentTemplates.js");

// Owner, 28 Dec 2026: every Economics tab gets free markets; US figures come from FRED because BLS blocks the bot.
const mainnet = parseGenerationTemplates(repositoryConfigJson(TEMPLATES_FILE, "mainnet")!);
const economics = mainnet.filter((template) => template.category === "Economics");
const calendar = loadReleaseCalendar(process.cwd(), "mainnet");

test("no Economics template reads BLS any more", () => {
  assert.equal(economics.some((template) => template.sourceId === "bls"), false);
});

test("every official-calendar Economics template names a known event with official dates", () => {
  for (const template of economics.filter((t) => t.release?.calendar === "official")) {
    const event = (template.release as { event: string }).event;
    assert.ok(RELEASE_EVENTS[event], `${template.id}: unknown event ${event}`);
  }
  for (const entry of calendar) assert.ok(isOfficialSource(entry.event, entry.source), `${entry.event}: ${entry.source}`);
});

test("the US FRED release markets have their 2027 dates", () => {
  const dated = (event: string) => calendar.filter((entry) => entry.event === event).length;
  for (const event of ["US jobs report", "US CPI release", "US PPI release", "US job openings (JOLTS)", "US retail sales release"]) {
    assert.ok(dated(event) >= 4, `${event} needs dates`);
  }
  assert.ok(dated("US jobless claims (weekly)") >= 20);
  assert.ok(dated("US mortgage rate (weekly)") >= 20);
  const jobs = calendar.find((entry) => entry.event === "US jobs report" && entry.period === "December 2026");
  assert.equal(jobs?.at, Date.parse("2027-01-08T13:30:00Z"));
  assert.equal(jobs?.observationDate, "2026-12-01");
});

test("monthly percent-change markets use a half-step line; level markets refund an unchanged figure", () => {
  const byId = new Map(economics.map((template) => [template.id, template]));
  for (const id of ["fred-us-cpi-release", "fred-us-core-cpi-release", "fred-us-ppi-release", "fred-us-retail-sales-release", "fred-us-industrial-production-release"]) {
    assert.equal(byId.get(id)?.targetHalfStep, true, id);
    assert.ok(typeof byId.get(id)?.query.units === "string", id);
  }
  for (const id of ["fred-us-unemployment-release", "fred-us-payrolls-release", "fred-us-jobless-claims-week", "fred-us-mortgage-30y-week"]) {
    assert.equal(byId.get(id)?.refundIfUnchanged, true, id);
  }
});

test("targetHalfStep is refused outside official-calendar FRED templates", () => {
  const raw = (JSON.parse(readFileSync(TEMPLATES_FILE, "utf8")) as Array<Record<string, unknown>>).find((t) => t.id === "fred-us-cpi-release")!;
  assert.equal(parseGenerationTemplates(JSON.stringify([raw])).length, 1);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...raw, comparison: "BELOW" }])), /targetHalfStep/);
  const { targetRounding: _rounding, ...withoutRounding } = raw;
  assert.throws(() => parseGenerationTemplates(JSON.stringify([withoutRounding])), /targetHalfStep/);
});

test("free extras (owner, 28 Dec 2026): financial stress, 15-year mortgage, euro area and UK releases have dates", () => {
  const ids = new Set(economics.map((template) => template.id));
  for (const id of ["fred-us-financial-stress-week", "fred-us-mortgage-15y-week", "ea-inflation-higher", "uk-inflation-higher", "uk-unemployment-higher", "uk-gdp-growth"]) {
    assert.ok(ids.has(id), id);
  }
  const dated = (event: string) => calendar.filter((entry) => entry.event === event).length;
  assert.ok(dated("US financial stress index (weekly)") >= 20);
  assert.ok(dated("Euro area inflation flash") >= 5);
  assert.ok(dated("UK labour market release") >= 2);
  assert.equal(calendar.find((entry) => entry.event === "UK CPI release")?.at, Date.parse("2027-01-20T07:00:00Z"));
});
