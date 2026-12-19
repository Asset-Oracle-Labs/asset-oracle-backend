import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";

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

test("year-end markets: Bitcoin, Ethereum, naira, cedi, shilling and BUIDL, lines from today's value", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
  const yearly = all.filter((template) => template.window === "year");
  assert.deepEqual(yearly.map((template) => template.id).sort(), [
    "btc-year-end-above-today", "buidl-year-end-bigger", "eth-year-end-above-today",
    "usd-ghs-year-end-above-today", "usd-kes-year-end-above-today", "usd-ngn-year-end-above-today",
  ]);
  assert.equal(generator.parseGenerationTemplates(JSON.stringify(yearly)).length, 6);
  // Staking stops a day before the year-end reading (19 Dec 2026), the most the validators' 48 hours allow.
  for (const template of yearly) assert.equal(template.stakingCutoffMinutes, 1440, String(template.id));
  const times = generator.windowMarketTimes({ closeAfterMinutes: 524000, resolveAfterMinutes: 524045 }, "2026-12-31", Date.parse("2026-12-05T06:00:00Z"))!;
  assert.equal(new Date(times.closesAt).toISOString(), "2026-12-31T23:30:00.000Z");
});

test("a weekly price window is refused; price windows need a line from the live value", () => {
  const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;
  const btc = all.find((template) => template.id === "btc-year-end-above-today")!;
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...btc, window: "week" }])), /window/);
});
