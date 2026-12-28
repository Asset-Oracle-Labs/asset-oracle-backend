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

test("templates fall into the groups the site shows (owner's market sets, 22 Dec 2026)", () => {
  const groups = new Map<string, number>();
  for (const template of templates) groups.set(quotaGroupOf(template), (groups.get(quotaGroupOf(template)) ?? 0) + 1);
  assert.deepEqual([...groups.keys()].sort(), [
    "Digital Assets:market", "Digital Assets:regional", "Digital Assets:stablecoin", "Economics", "RWA", "Regional", "Regional:weather",
    "Sports:american-football", "Sports:basketball", "Sports:football", "Sports:hockey", "Sports:mma", "Sports:tennis",
  ]);
  // Bitcoin, Ethereum, Solana, BNB and XRP price markets were dropped (owner, 22 Dec 2026): Quick Rounds and the
  // range sets cover them.
  assert.equal(groups.get("Digital Assets:major"), undefined);
  // CoinMarketCap's crypto market figures (owner, 28 Dec 2026): 2 daily and 6 weekly.
  assert.equal(groups.get("Digital Assets:market"), 8);
  // One "supply grows" market a week per stablecoin: USDT, USDC, cNGN, ZARP, KESm and GHSm.
  assert.equal(groups.get("Digital Assets:stablecoin"), 6);
  // One market per token (owner, 22 Dec 2026): 8 tokens' 24-hour average against the last day's + SHALOM and WNT
  // median higher-or-lower (2) + Genesis sales over 24 hours, the Asset Chain Pulse and whale trade markets (3) +
  // the Asset Chain network day markets: transactions, DEX volume and value locked (3, 25 Dec 2026).
  assert.equal(groups.get("Digital Assets:regional"), 16);
  assert.equal(quotaGroupOf({ id: "x", category: "Digital Assets", sourceId: "coingecko", query: { coinId: "xend-finance" } }), "Digital Assets:regional");
  assert.equal(quotaGroupOf({ id: "x", category: "Sports", sourceId: "livetennisapi" }), "Sports:tennis");
});

test("each day starts a group further along its list, so every template gets a turn", () => {
  const majors = templates.filter((t) => quotaGroupOf(t) === "Digital Assets:regional");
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
  assert.equal(football.templateLimit, 1); // 4 slots over 11 soccer templates (football-data's 7 and Highlightly's 4)
  assert.equal(football.groupTemplateIds.length, 11);
  assert.equal(groupQuotaFor("wkc-avg-price-higher", templates, 4)!.templateLimit, 1);
  assert.equal(groupQuotaFor("nba-home-win", templates, 4)!.templateLimit, 1);
  assert.equal(groupQuotaFor("missing", templates, 4), undefined);
});

test("Lagos days start at 23:00 UTC", () => {
  assert.equal(lagosDayIndex(Date.UTC(2026, 11, 2, 22, 59)), lagosDayIndex(Date.UTC(2026, 11, 2, 0, 0)));
  assert.equal(lagosDayIndex(Date.UTC(2026, 11, 2, 23, 0)), lagosDayIndex(Date.UTC(2026, 11, 2, 0, 0)) + 1);
});
