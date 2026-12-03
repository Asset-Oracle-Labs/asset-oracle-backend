import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { mergeConfigLists, repositoryConfigJson, mainnetExtraFile } = await import("./networkConfig.js");
const { parseGenerationTemplates } = await import("./marketProposalGenerator.js");
const { loadReleaseCalendar, RELEASE_EVENTS, isOfficialSource, parseReleaseCalendar } = await import("./officialReleaseCalendar.js");
const { loadCurrentTemplateKeys, TEMPLATES_FILE } = await import("./currentTemplates.js");

const shared = JSON.parse(readFileSync(TEMPLATES_FILE, "utf8")) as Array<{ id: string }>;
const extras = JSON.parse(readFileSync(mainnetExtraFile(TEMPLATES_FILE), "utf8")) as Array<{ id: string; sourceId: string; release?: { event: string } }>;

test("the mainnet extras file sits next to the shared file", () => {
  assert.equal(mainnetExtraFile("config/release-calendar.json"), "config/release-calendar.mainnet-extra.json");
});

test("extras are added, and an extra with the same id replaces the shared entry", () => {
  const merged = mergeConfigLists([{ id: "a", v: 1 }, { id: "b", v: 1 }, { event: "x" }], [{ id: "b", v: 2 }, { id: "c", v: 1 }]);
  assert.deepEqual(merged, [{ id: "a", v: 1 }, { event: "x" }, { id: "b", v: 2 }, { id: "c", v: 1 }]);
});

test("testnet keeps exactly today's templates; mainnet gets them all plus the extras", () => {
  assert.equal(loadCurrentTemplateKeys(process.cwd(), {}, "testnet")?.length, shared.length);
  const mainnet = loadCurrentTemplateKeys(process.cwd(), {}, "mainnet") ?? [];
  assert.equal(mainnet.length, shared.length + extras.length);
  assert.equal(new Set(mainnet.map((t) => t.id)).size, mainnet.length, "template ids are unique");
});

test("every mainnet template passes the generator's own checks", () => {
  const json = repositoryConfigJson(TEMPLATES_FILE, "mainnet");
  assert.ok(json);
  const parsed = parseGenerationTemplates(json);
  assert.equal(parsed.length, shared.length + extras.length);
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
