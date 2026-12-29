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

test("mainnet gets the shared templates plus the extras, and testnet gets the same unless switched back", () => {
  assert.equal(loadCurrentTemplateKeys(process.cwd(), { MAINNET_MARKETS_ON_TESTNET: "false" }, "testnet")?.length, shared.length);
  const mainnet = loadCurrentTemplateKeys(process.cwd(), {}, "mainnet") ?? [];
  assert.equal(loadCurrentTemplateKeys(process.cwd(), {}, "testnet")?.length, mainnet.length);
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

test("mainnet release dates are valid, on official sites, and testnet carries them too", () => {
  const extraDates = parseReleaseCalendar(readFileSync("config/release-calendar.mainnet-extra.json", "utf8"));
  assert.ok(extraDates.length > 0);
  for (const entry of extraDates) {
    assert.ok(RELEASE_EVENTS[entry.event], `unknown event ${entry.event}`);
    assert.ok(isOfficialSource(entry.event, entry.source), `${entry.event} source must be on the official site`);
  }
  const testnet = loadReleaseCalendar(process.cwd(), "testnet");
  const mainnet = loadReleaseCalendar(process.cwd(), "mainnet");
  const shared = JSON.parse(readFileSync("config/release-calendar.json", "utf8")).length;
  assert.equal(mainnet.length, shared + extraDates.length);
  assert.equal(testnet.length, mainnet.length);
});

test("weather markets are about tomorrow, close at 23:30 UTC and get a 1-hour wait after the vote", async () => {
  const { challengePeriodSecondsFor } = await import("./publicationVerification.js");
  const json = repositoryConfigJson(TEMPLATES_FILE, "mainnet");
  const weather = parseGenerationTemplates(json!).filter((t) => t.sourceId === "open-meteo");
  assert.ok(weather.length >= 5);
  for (const template of weather) {
    assert.equal(template.query.startDate, template.query.endDate);
    assert.doesNotMatch(template.question, /\{\{weatherDate\}\}/, "the date is filled in");
  }
  // Settlement waits 1 hour after the validators' result (owner, 13 Dec 2026); they have 48 hours on Verify to vote.
  assert.equal(challengePeriodSecondsFor("open-meteo", Date.UTC(2026, 11, 4, 23, 30) / 1000), 3600);
});

test("testnet carries mainnet's full market set unless MAINNET_MARKETS_ON_TESTNET=false", () => {
  const testnet = JSON.parse(repositoryConfigJson(TEMPLATES_FILE, "testnet", process.cwd(), {})!) as { id: string }[];
  const plain = JSON.parse(repositoryConfigJson(TEMPLATES_FILE, "testnet", process.cwd(), { MAINNET_MARKETS_ON_TESTNET: "false" })!) as { id: string }[];
  const mainnet = JSON.parse(repositoryConfigJson(TEMPLATES_FILE, "mainnet", process.cwd(), {})!) as { id: string }[];
  // Mainnet-only templates (the central bank and statistics-office releases) reach testnet too.
  assert.ok(testnet.some((template) => template.id === "cbn-mpc-rate-hold"));
  assert.equal(testnet.length, mainnet.length);
  assert.ok(!plain.some((template) => template.id === "cbn-mpc-rate-hold"));
});
