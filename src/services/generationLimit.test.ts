import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dailyPerGroupLimit, groupQuotaFor, lagosDayIndex, quotaGroupOf, rotateTemplatesForDay, type QuotaTemplate } from "./generationLimit.js";

const templates: QuotaTemplate[] = (() => {
  const raw = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8"));
  return (Array.isArray(raw) ? raw : raw.templates) as QuotaTemplate[];
})();

test("the per-group quota is off unless a positive number is set", () => {
  assert.equal(dailyPerGroupLimit({}), null);
  assert.equal(dailyPerGroupLimit({ MARKET_GENERATION_DAILY_PER_GROUP: "0" }), null);
  assert.equal(dailyPerGroupLimit({ MARKET_GENERATION_DAILY_PER_GROUP: "x" }), null);
  assert.equal(dailyPerGroupLimit({ MARKET_GENERATION_DAILY_PER_GROUP: "4" }), 4);
});

test("templates fall into the ten groups the site shows", () => {
  const groups = new Map<string, number>();
  for (const template of templates) groups.set(quotaGroupOf(template), (groups.get(quotaGroupOf(template)) ?? 0) + 1);
  assert.deepEqual([...groups.keys()].sort(), [
    "Digital Assets:major", "Digital Assets:regional", "Digital Assets:stablecoin", "Economics", "RWA", "Regional", "Regional:weather",
    "Sports:american-football", "Sports:basketball", "Sports:cricket", "Sports:football", "Sports:formula-1", "Sports:mma", "Sports:rugby", "Sports:tennis",
  ]);
  assert.equal(groups.get("Digital Assets:major"), 12); // 10 daily + Bitcoin and Ethereum year-end
  assert.equal(groups.get("Digital Assets:stablecoin"), 10);
  // One market per token (owner, 22 Dec 2026): 8 tokens' 24-hour average against the last day's + SHALOM and WNT
  // median higher-or-lower (2) + Genesis sales over 24 hours, the Asset Chain Pulse and whale trade markets (3)
  // + the discovered-token template (1, expanded per token at generation time).
  assert.equal(groups.get("Digital Assets:regional"), 14);
  assert.equal(quotaGroupOf({ id: "x", category: "Digital Assets", sourceId: "coingecko", query: { coinId: "xend-finance" } }), "Digital Assets:regional");
  assert.equal(quotaGroupOf({ id: "x", category: "Sports", sourceId: "livetennisapi" }), "Sports:tennis");
});

test("each day starts a group further along its list, so every template gets a turn", () => {
  const majors = templates.filter((t) => quotaGroupOf(t) === "Digital Assets:major");
  const firstFour = (day: number) => rotateTemplatesForDay(majors, day, 4).slice(0, 4).map((t) => t.id);
  assert.deepEqual(firstFour(0), majors.slice(0, 4).map((t) => t.id));
  assert.deepEqual(firstFour(1), majors.slice(4, 8).map((t) => t.id));
  const seen = new Set([0, 1, 2, 3, 4].flatMap(firstFour));
  assert.equal(seen.size, majors.length);
  // Rotation never moves a template into another group's place.
  const all = rotateTemplatesForDay(templates, 7, 4);
  assert.equal(all.length, templates.length);
  assert.equal(new Set(all.map((t) => t.id)).size, templates.length);
});

test("one template may take only its share of the group's quota", () => {
  const football = groupQuotaFor("football-home-win", templates, 4)!;
  assert.equal(football.groupLimit, 4);
  assert.equal(football.templateLimit, 1); // 4 slots over 7 football templates (the Milestone 3 match card)
  assert.equal(football.groupTemplateIds.length, 7);
  assert.equal(groupQuotaFor("btc-above-spot-plus-2", templates, 4)!.templateLimit, 1);
  assert.equal(groupQuotaFor("nba-home-win", templates, 4)!.templateLimit, 1);
  assert.equal(groupQuotaFor("missing", templates, 4), undefined);
});

test("Lagos days start at 23:00 UTC", () => {
  assert.equal(lagosDayIndex(Date.UTC(2026, 11, 2, 22, 59)), lagosDayIndex(Date.UTC(2026, 11, 2, 0, 0)));
  assert.equal(lagosDayIndex(Date.UTC(2026, 11, 2, 23, 0)), lagosDayIndex(Date.UTC(2026, 11, 2, 0, 0)) + 1);
});
