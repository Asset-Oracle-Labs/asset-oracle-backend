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

test("the repository's AssetClaw templates parse: volume, trades, Genesis sales and discovery", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const templates = generator.parseGenerationTemplates(raw);
  const ids = new Set(templates.map((template) => template.id));
  for (const id of ["shalom-volume-up", "shalom-trades-up", "wnt-volume-up", "wnt-trades-up", "assetclaw-genesis-sales-any-7d",
    "assetclaw-genesis-sales-5-7d", "assetchain-discovered-median-price-up-5", "assetchain-discovered-median-price-down-5"]) {
    assert.ok(ids.has(id), id);
  }
});

test("discovery: verified, safe, deep-enough tokens without their own template, deepest first", () => {
  const raw = readFileSync("config/market-generation-templates.json", "utf8");
  const template = generator.parseGenerationTemplates(raw).find((item) => item.id === "assetchain-discovered-median-price-up-5")!;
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
  assert.equal(made[0].id, `assetchain-discovered-median-price-up-5:0x${"b".repeat(40)}`);
  assert.match(made[0].question, /^Will BBB's median price/);
  assert.equal(made[0].query.tokenAddress, `0x${"b".repeat(40)}`);
  assert.equal("discover" in made[0], false);
  assert.deepEqual(generator.expandDiscoveryTemplate(template, [], new Set(), 1000), []);
});

test("discovered markets count as current templates; others do not", () => {
  const keys = parseTemplateKeys(readFileSync("config/market-generation-templates.json", "utf8"));
  assert.equal(isCurrentTemplateId(`assetchain-discovered-median-price-up-5:0x${"b".repeat(40)}`, keys), true);
  assert.equal(isCurrentTemplateId(`shalom-volume-up:0x${"b".repeat(40)}`, keys), false);
  assert.equal(isCurrentTemplateId("shalom-volume-up", keys), true);
});

test("one AssetClaw market at a time: all wait while one is open", () => {
  const due = [
    { template: { id: "btc-up", sourceId: "coingecko" } },
    { template: { id: "shalom-median-price-up-5", sourceId: "assetclaw" } },
    { template: { id: "shalom-volume-up", sourceId: " AssetClaw " } },
  ];
  const plan = generator.planAssetClawTurn(due, true, new Map());
  assert.deepEqual(plan.run.map((item) => item.template.id), ["btc-up"]);
  assert.equal(plan.waiting, 2);
});

test("one AssetClaw market at a time: when none is open they take turns, longest-waiting first", () => {
  const due = [
    { template: { id: "shalom-median-price-up-5", sourceId: "assetclaw" } },
    { template: { id: "btc-up", sourceId: "coingecko" } },
    { template: { id: "shalom-volume-up", sourceId: "assetclaw" } },
    { template: { id: "wnt-trades-up", sourceId: "assetclaw" } },
    { template: { id: "assetclaw-genesis-sales-any-7d", sourceId: "assetclaw" } },
  ];
  const lastMade = new Map([["shalom-median-price-up-5", 3_000], ["shalom-volume-up", 1_000], ["wnt-trades-up", 2_000]]);
  const plan = generator.planAssetClawTurn(due, false, lastMade);
  // Other markets first; then never-made, then the oldest; the run opens only the first that succeeds.
  assert.deepEqual(plan.run.map((item) => item.template.id),
    ["btc-up", "assetclaw-genesis-sales-any-7d", "shalom-volume-up", "wnt-trades-up", "shalom-median-price-up-5"]);
  assert.equal(plan.waiting, 0);
});
