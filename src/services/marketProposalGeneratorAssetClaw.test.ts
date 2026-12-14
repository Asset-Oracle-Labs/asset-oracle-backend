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

const token = (address: string, symbol: string, liquidityUsd: number, extra: Record<string, unknown> = {}) => parseAssetClawToken({
  address, symbol, liquidityUsd, mainPool: `0x${"9".repeat(40)}`, verified: true, safetyLevel: "high", ...extra,
});

test("the repository's AssetClaw templates parse: volume, trades, the three Genesis markets and discovery", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const templates = generator.parseGenerationTemplates(raw);
  const ids = new Set(templates.map((template) => template.id));
  for (const id of ["shalom-volume-up", "shalom-trades-up", "wnt-volume-up", "wnt-trades-up", "assetclaw-genesis-mints-5-7d",
    "assetclaw-chain-pulse-30-24h", "assetclaw-whale-trade-500-24h", "assetchain-discovered-median-price-higher", "shalom-median-price-higher", "wnt-median-price-higher"]) {
    assert.ok(ids.has(id), id);
  }
  // Owner, 14 Dec 2026: the Genesis sales markets could be gamed by people holding back; they are gone.
  assert.ok(!ids.has("assetclaw-genesis-sales-any-24h") && !ids.has("assetclaw-genesis-sales-5-7d"));
});

test("discovery: verified, safe, deep-enough tokens without their own template, deepest first", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const template = generator.parseGenerationTemplates(raw).find((item) => item.id === "assetchain-discovered-median-price-higher")!;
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

test("discovered markets count as current templates; others do not", () => {
  const keys = parseTemplateKeys(readFileSync("config/market-generation-templates.json", "utf8"));
  assert.equal(isCurrentTemplateId(`assetchain-discovered-median-price-higher:0x${"b".repeat(40)}`, keys), true);
  assert.equal(isCurrentTemplateId(`shalom-volume-up:0x${"b".repeat(40)}`, keys), false);
  assert.equal(isCurrentTemplateId("shalom-volume-up", keys), true);
});

test("AssetClaw types run on their own clocks: 24-hour types daily, the 7-day type weekly, merged price markets", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const templates = generator.parseGenerationTemplates(raw).filter((template) => template.sourceId === "assetclaw");
  const byId = new Map(templates.map((template) => [template.id, template]));
  const mints = byId.get("assetclaw-genesis-mints-5-7d")!;
  assert.deepEqual([mints.metric, mints.comparison, mints.targetValue, mints.closeAfterMinutes], ["nft_mints_7d", "AT_LEAST", 5, 10080]);
  const pulse = byId.get("assetclaw-chain-pulse-30-24h")!;
  assert.deepEqual([pulse.metric, pulse.comparison, pulse.targetValue, pulse.closeAfterMinutes], ["chain_pulse", "AT_LEAST", 30, 1440]);
  const whales = byId.get("assetclaw-whale-trade-500-24h")!;
  assert.deepEqual([whales.metric, whales.comparison, whales.targetValue, whales.closeAfterMinutes], ["whale_trades_24h", "ABOVE", 0, 1440]);
  for (const id of ["shalom-median-price-higher", "wnt-median-price-higher"]) {
    const template = byId.get(id)!;
    assert.equal(template.targetValue, 0);
    assert.equal(template.refundIfUnchanged, true);
  }
  assert.ok(!templates.some((template) => /median-price-(up|down)-5/.test(template.id)));
  assert.ok(templates.filter((template) => !template.discover).every((template) => template.alwaysGenerate === true));
});
