import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { before } from "node:test";
import { parseAssetClawToken } from "./assetClaw.js";
import { isCurrentTemplateId, parseTemplateKeys } from "./currentTemplates.js";

let generator: typeof import("./marketProposalGenerator.js");

before(async () => {
  // The generator imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  generator = await import("./marketProposalGenerator.js");
});

const DISCOVERY_TEMPLATE = {"id":"assetchain-discovered-median-price-higher","category":"Digital Assets","question":"Will {{symbol}}'s median price rise in the 24h to {{readAt}}?","description":"Resolved from AssetClaw Markets (Asset Chain Swap): the median of {{symbol}}'s 24 hourly closing prices in its main pool over the 24 hours to {{readAt}}, against the 24 hours before that (while staking was open). All 24 hours that decide it come after staking closes ({{stakingClosesAt}}). The median means one trade or a few hours of pumping cannot decide it. Picked automatically among verified Asset Chain tokens with at least the minimum pool liquidity. YES if higher, NO if lower; if exactly the same, everyone is refunded. Data: AssetClaw Markets.","sourceId":"assetclaw","metric":"median_price_change_24h_pct","comparison":"ABOVE","targetValue":0,"query":{"chain":"assetchain"},"closeAfterMinutes":2880,"resolveAfterMinutes":2895,"stakingCutoffMinutes":1440,"discover":{"count":20},"refundIfUnchanged":true};

const token = (address: string, symbol: string, liquidityUsd: number, extra: Record<string, unknown> = {}) => parseAssetClawToken({
  address, symbol, liquidityUsd, mainPool: `0x${"9".repeat(40)}`, verified: true, safetyLevel: "high", ...extra,
});

test("the repository's AssetClaw templates parse: one median market each for SHALOM and WNT, the Pulse and whale trades", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const templates = generator.parseGenerationTemplates(raw);
  const ids = new Set(templates.map((template) => template.id));
  for (const id of ["assetclaw-genesis-sale-24h", "assetclaw-chain-pulse-higher", "assetclaw-whale-trade-500-24h", "shalom-median-price-higher", "wnt-median-price-higher"]) {
    assert.ok(ids.has(id), id);
  }
  // The discovered-token markets were dropped (owner, 22 Dec 2026).
  assert.ok(!ids.has("assetchain-discovered-median-price-higher"));
  // Owner, 14 Dec 2026: the Genesis sales markets could be gamed by people holding back; they are gone.
  assert.ok(!ids.has("assetclaw-genesis-sales-any-24h") && !ids.has("assetclaw-genesis-sales-5-7d"));
  // One market per token (owner, 22 Dec 2026): SHALOM and WNT keep only the median price market; the Genesis mint
  // market is gone too, so AssetClaw's own markets are Genesis sales over 24 hours, the Pulse and whale trades.
  for (const id of ["shalom-volume-up", "shalom-trades-up", "wnt-volume-up", "wnt-trades-up", "assetclaw-genesis-mint-24h"]) {
    assert.ok(!ids.has(id), id);
  }
});

test("discovery: verified, safe, deep-enough tokens without their own template, deepest first", () => {
  // The template as it was before the owner dropped discovered tokens (22 Dec 2026); the expansion logic stays.
  const template = generator.parseGenerationTemplates(JSON.stringify([DISCOVERY_TEMPLATE]))[0]!;
  const shalom = "0xf20f989caf263c513f9183b4fed88f14fc04c8db";
  const tokens = [
    token(shalom, "SHALOM", 90_000),                                        // has its own template
    token(`0x${"a".repeat(40)}`, "AAA", 5_000),
    token(`0x${"b".repeat(40)}`, "BBB", 50_000),
    token(`0x${"c".repeat(40)}`, "CCC", 400),                               // below the guard
    token(`0x${"d".repeat(40)}`, "DDD", 80_000, { verified: false }),       // not verified
    token(`0x${"e".repeat(40)}`, "EEE", 70_000, { safetyLevel: "watch" }),  // safety not high or medium
    token(`0x${"f".repeat(40)}`, "FFF", 60_000, { hidden: true }),          // spam
    token(`0x${"1".repeat(40)}`, "GGG", 3_000),
    token(`0x${"2".repeat(40)}`, "HHH", 2_000),
  ];
  const made = generator.expandDiscoveryTemplate(template, tokens, new Set([shalom]), 1000);
  // Milestone 3: every token that passes the safety check, up to 20.
  assert.deepEqual(made.map((item) => item.query.tokenSymbol), ["BBB", "AAA", "GGG", "HHH"]);
  assert.equal(made[0].id, `assetchain-discovered-median-price-higher:0x${"b".repeat(40)}`);
  assert.match(made[0].question, /^Will BBB's median price/);
  assert.equal(made[0].query.tokenAddress, `0x${"b".repeat(40)}`);
  assert.equal("discover" in made[0], false);
  assert.deepEqual(generator.expandDiscoveryTemplate(template, [], new Set(), 1000), []);
});

test("discovered markets count as current only while their template exists; others do not", () => {
  const keys = parseTemplateKeys(JSON.stringify([DISCOVERY_TEMPLATE, { id: "shalom-median-price-higher", sourceId: "assetclaw", metric: "median_price_change_24h_pct", query: {} }]));
  assert.equal(isCurrentTemplateId(`assetchain-discovered-median-price-higher:0x${"b".repeat(40)}`, keys), true);
  assert.equal(isCurrentTemplateId(`assetchain-discovered-median-price-higher:0x${"b".repeat(40)}`,
    parseTemplateKeys(readFileSync("config/market-generation-templates.json", "utf8"))), false);
  assert.equal(isCurrentTemplateId(`shalom-median-price-higher:0x${"b".repeat(40)}`, keys), false);
  assert.equal(isCurrentTemplateId("shalom-median-price-higher", keys), true);
  assert.equal(isCurrentTemplateId("shalom-volume-up", keys), false);
});

test("AssetClaw markets: every figure is counted after staking closes, and the Pulse line is the Pulse now", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const templates = generator.parseGenerationTemplates(raw).filter((template) => template.sourceId === "assetclaw");
  const byId = new Map(templates.map((template) => [template.id, template]));
  // 19 Dec 2026: the Pulse was 46 while the line was a fixed 30. The line is now the Pulse when the market opens.
  const pulse = byId.get("assetclaw-chain-pulse-higher")!;
  assert.deepEqual([pulse.metric, pulse.comparison, pulse.targetValue, pulse.targetMode, pulse.targetOffsetPercent, pulse.refundIfUnchanged, pulse.stakingCutoffMinutes],
    ["chain_pulse", "ABOVE", undefined, "percent_from_spot", 0, true, 720]);
  // Genesis sales over 24 hours (owner, 22 Dec 2026, in place of 7 days, which cannot be counted after staking closes).
  const sales = byId.get("assetclaw-genesis-sale-24h")!;
  assert.deepEqual([sales.metric, sales.comparison, sales.targetValue, sales.closeAfterMinutes, sales.stakingCutoffMinutes], ["nft_sales_24h", "AT_LEAST", 1, 2880, 1440]);
  const whales = byId.get("assetclaw-whale-trade-500-24h")!;
  assert.deepEqual([whales.metric, whales.comparison, whales.targetValue, whales.closeAfterMinutes, whales.stakingCutoffMinutes], ["whale_trades_24h", "ABOVE", 0, 2880, 1440]);
  for (const template of templates.filter((item) => item.metric.endsWith("_change_24h_pct"))) {
    // The day compared comes wholly after staking closes; the day before is the one people could see.
    assert.equal(template.closeAfterMinutes, 2880, template.id);
    assert.equal(template.stakingCutoffMinutes, 1440, template.id);
  }
  for (const id of ["shalom-median-price-higher", "wnt-median-price-higher"]) {
    const template = byId.get(id)!;
    assert.equal(template.targetValue, 0);
    assert.equal(template.refundIfUnchanged, true);
  }
  assert.ok(!templates.some((template) => /median-price-(up|down)-5/.test(template.id)));
  assert.ok(templates.filter((template) => !template.discover).every((template) => template.alwaysGenerate === true));
});

test("SHALOM, WNT and AssetClaw's own markets open every day and are tried on every generator run (owner, 22 Dec 2026)", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const templates = generator.parseGenerationTemplates(raw);
  const daily = ["shalom-median-price-higher", "wnt-median-price-higher", "assetclaw-genesis-sale-24h", "assetclaw-chain-pulse-higher", "assetclaw-whale-trade-500-24h"];
  for (const id of daily) {
    const template = templates.find((item) => item.id === id)!;
    assert.ok(template, id);
    assert.equal(generator.isEveryRunTemplate(template), true, id);
    // Staking is open for at most a day, so the next market can open the next day.
    assert.ok(template.closeAfterMinutes - (template.stakingCutoffMinutes ?? 0) <= 1440, id);
  }
  // Every AssetClaw template with a token of its own is one of them; discovered tokens keep to their category's turn.
  const own = templates.filter((template) => template.sourceId === "assetclaw" && !template.discover).map((template) => template.id);
  assert.deepEqual(own.sort(), [...daily].sort());
  const discovered = generator.parseGenerationTemplates(JSON.stringify([DISCOVERY_TEMPLATE]))[0]!;
  assert.equal(generator.isEveryRunTemplate(discovered), false);
  assert.equal(generator.isEveryRunTemplate({ sourceId: "coingecko", alwaysGenerate: true }), false);
});

test("24-hour tokens: one market each, their 24-hour average against the last day's, unchanged refunded (owner, 22 Dec 2026)", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const templates = generator.parseGenerationTemplates(raw);
  const averages = templates.filter((template) => template.sourceId === "coingecko" && template.metric === "market_data.average_price_24h.usd");
  assert.deepEqual(averages.map((template) => template.query.coinId).sort(),
    ["crepe-2", "giant-token", "ocicat-token", "phoenix-token-2", "tartswap", "water-rabbit", "wiki-cat", "xend-finance"]);
  for (const template of averages) {
    assert.equal(generator.isAverageVersusLastDayTemplate(template), true, template.id);
    assert.deepEqual([template.comparison, template.stakingCutoffMinutes, template.closeAfterMinutes], ["ABOVE", 1440, 2880], template.id);
    assert.match(template.question, /last-day average of \$\{\{targetValue\}\}/, template.id);
  }
  assert.equal(generator.isAverageVersusLastDayTemplate({ sourceId: "coingecko", metric: "market_data.average_price_24h.usd", targetMode: "percent_from_spot", targetOffsetPercent: 3 }), false);
});
