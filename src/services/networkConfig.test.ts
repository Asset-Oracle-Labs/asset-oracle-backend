import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { mergeConfigLists, repositoryConfigJson, mainnetExtraFile } = await import("./networkConfig.js");
const { parseGenerationTemplates } = await import("./marketProposalGenerator.js");
const { loadReleaseCalendar, RELEASE_EVENTS, isOfficialSource, parseReleaseCalendar } = await import("./officialReleaseCalendar.js");
const { loadCurrentTemplateKeys, TEMPLATES_FILE } = await import("./currentTemplates.js");

const shared = JSON.parse(readFileSync(TEMPLATES_FILE, "utf8")) as Array<{ id: string }>;
const extrasFile = JSON.parse(readFileSync(mainnetExtraFile(TEMPLATES_FILE), "utf8")) as Array<{ id: string; sourceId: string; remove?: boolean; release?: { event: string } }>;
const removed = extrasFile.filter((t) => t.remove).map((t) => t.id);
const extras = extrasFile.filter((t) => !t.remove);

test("the mainnet extras file sits next to the shared file", () => {
  assert.equal(mainnetExtraFile("config/release-calendar.json"), "config/release-calendar.mainnet-extra.json");
});

test("extras are added, an extra with the same id replaces the shared entry, and a removal takes it out", () => {
  const merged = mergeConfigLists([{ id: "a", v: 1 }, { id: "b", v: 1 }, { id: "d", v: 1 }, { event: "x" }], [{ id: "b", v: 2 }, { id: "c", v: 1 }, { id: "d", remove: true }]);
  assert.deepEqual(merged, [{ id: "a", v: 1 }, { event: "x" }, { id: "b", v: 2 }, { id: "c", v: 1 }]);
});

test("testnet keeps exactly today's templates; mainnet gets them all plus the extras", () => {
  assert.equal(loadCurrentTemplateKeys(process.cwd(), {}, "testnet")?.length, shared.length);
  const mainnet = loadCurrentTemplateKeys(process.cwd(), {}, "mainnet") ?? [];
  assert.equal(mainnet.length, shared.length - removed.length + extras.length);
  assert.equal(new Set(mainnet.map((t) => t.id)).size, mainnet.length, "template ids are unique");
  for (const id of removed) assert.ok(!mainnet.some((t) => t.id === id), `${id} is taken out on mainnet`);
});

test("every mainnet template passes the generator's own checks", () => {
  const json = repositoryConfigJson(TEMPLATES_FILE, "mainnet");
  assert.ok(json);
  const parsed = parseGenerationTemplates(json);
  assert.equal(parsed.length, shared.length - removed.length + extras.length);
});

test("every release-based extra names an event the calendar knows", () => {
  for (const template of extras.filter((t) => t.sourceId === "official-release")) {
    assert.ok(template.release && RELEASE_EVENTS[template.release.event], `${template.id}: unknown event`);
  }
});

test("mainnet release dates are valid, on official sites, and testnet's calendar is unchanged", () => {
  const extraDates = parseReleaseCalendar(readFileSync("config/release-calendar.mainnet-extra.json", "utf8"));
  assert.ok(extraDates.length > 0);
  for (const entry of extraDates) {
    assert.ok(RELEASE_EVENTS[entry.event], `unknown event ${entry.event}`);
    assert.ok(isOfficialSource(entry.event, entry.source), `${entry.event} source must be on the official site`);
  }
  const testnet = loadReleaseCalendar(process.cwd(), "testnet");
  const mainnet = loadReleaseCalendar(process.cwd(), "mainnet");
  assert.equal(testnet.length, JSON.parse(readFileSync("config/release-calendar.json", "utf8")).length);
  assert.equal(mainnet.length, testnet.length + extraDates.length);
});

test("weather markets are about tomorrow, close at 23:30 UTC and get the 24-hour validator window", async () => {
  const { challengePeriodSecondsFor } = await import("./publicationVerification.js");
  const json = repositoryConfigJson(TEMPLATES_FILE, "mainnet");
  const weather = parseGenerationTemplates(json!).filter((t) => t.sourceId === "open-meteo");
  assert.ok(weather.length >= 5);
  for (const template of weather) {
    assert.equal(template.query.startDate, template.query.endDate);
    assert.doesNotMatch(template.question, /\{\{weatherDate\}\}/, "the date is filled in");
  }
  // A 23:30 UTC close: the 24-hour deadline falls in the Lagos night, so it moves to 11:00 Lagos (10:00 UTC) next morning.
  const close = Date.UTC(2026, 11, 4, 23, 30) / 1000;
  const period = challengePeriodSecondsFor("open-meteo", close);
  assert.equal(new Date((close + period) * 1000).toISOString(), "2026-12-06T10:00:00.000Z");
  assert.ok(period > 26.5 * 3600, "the market is read before the validators' deadline");
});

test("MAINNET_MARKETS_ON_TESTNET=true lets testnet preview mainnet's market set", () => {
  const plain = JSON.parse(repositoryConfigJson(TEMPLATES_FILE, "testnet", process.cwd(), {})!) as { id: string }[];
  const preview = JSON.parse(repositoryConfigJson(TEMPLATES_FILE, "testnet", process.cwd(), { MAINNET_MARKETS_ON_TESTNET: "true" })!) as { id: string }[];
  const mainnet = JSON.parse(repositoryConfigJson(TEMPLATES_FILE, "mainnet", process.cwd(), {})!) as { id: string }[];
  assert.ok(!plain.some((template) => template.id.startsWith("afriflux-")));
  assert.ok(preview.some((template) => template.id.startsWith("afriflux-")));
  assert.equal(preview.length, mainnet.length);
});
