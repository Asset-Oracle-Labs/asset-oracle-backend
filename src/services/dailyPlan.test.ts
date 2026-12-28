import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assetKeyOf, categoryQuotaFor, dailyPerCategoryLimit, isDailyTemplate, oppositeTwins, planDailyTemplates, UNLIMITED_PER_CATEGORY, type PlanTemplate } from "./generationLimit.js";

const all = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as PlanTemplate[];

test("there is no daily limit unless set; a number sets one, 0 switches it off", () => {
  assert.equal(dailyPerCategoryLimit({}), null);
  assert.equal(dailyPerCategoryLimit({ MARKET_GENERATION_DAILY_PER_CATEGORY: "" }), null);
  assert.equal(dailyPerCategoryLimit({ MARKET_GENERATION_DAILY_PER_CATEGORY: "7" }), 7);
  assert.equal(dailyPerCategoryLimit({ MARKET_GENERATION_DAILY_PER_CATEGORY: "10" }), 10);
  assert.equal(dailyPerCategoryLimit({ MARKET_GENERATION_DAILY_PER_CATEGORY: "0" }), null);
});

test("only daily markets share the limit: sports, weekly, monthly, yearly and release markets do not", () => {
  const byId = (id: string) => all.find((template) => template.id === id)!;
  assert.equal(isDailyTemplate(byId("tesla-xstock-above-spot-plus-2")), true);
  assert.equal(isDailyTemplate(byId("weather-temp-lagos")), true);
  assert.equal(isDailyTemplate(byId("quake-world-m6-day")), false);
  assert.equal(isDailyTemplate(byId("usd-ngn-year-end-above-today")), false);
  // A 24-hour figure read a day after staking closes is still a daily market (staking is open for a day).
  assert.equal(isDailyTemplate(byId("shalom-median-price-higher")), true);
  for (const template of all.filter((item) => item.category === "Sports")) assert.equal(isDailyTemplate(template), false);
});

test("one question per asset per day, alternating direction, and SHALOM and WNT always first", () => {
  const crypto = all.filter((template) => template.category === "Digital Assets");
  for (const day of [20000, 20001]) {
    const plan = planDailyTemplates(crypto, day, 7).filter(isDailyTemplate);
    const keys = plan.map((template) => assetKeyOf(template));
    assert.equal(new Set(keys).size, keys.length, "no asset twice");
    const firstTwo = plan.slice(0, 2).map((template) => String(template.query?.tokenSymbol ?? ""));
    assert.deepEqual([...firstTwo].sort(), ["SHALOM", "WNT"]);
  }
  const rwa = all.filter((template) => template.category === "RWA");
  // A limit high enough for every RWA asset (the bots run with no limit), so Tesla is in each day's plan.
  const tesla = (day: number) => planDailyTemplates(rwa, day, 100).find((template) => String(template.query?.coinId) === "tesla-xstock")!.id;
  assert.notEqual(tesla(20000), tesla(20001), "the direction alternates by day");
});

test("every daily asset gets a turn over the rotation", () => {
  const regional = all.filter((template) => template.category === "Regional");
  const dailyAssets = new Set(regional.filter(isDailyTemplate).map((template) => assetKeyOf(template)));
  const seen = new Set<string>();
  for (let day = 0; day < 20; day++) {
    planDailyTemplates(regional, day, 7).filter(isDailyTemplate).slice(0, 7).forEach((template) => seen.add(assetKeyOf(template)));
  }
  assert.equal(seen.size, dailyAssets.size);
});

test("the category quota counts every daily template of the category, one market each", () => {
  const quota = categoryQuotaFor("a", [{ id: "a", category: "RWA", sourceId: "x" }, { id: "b", category: "RWA", sourceId: "x" }], 7)!;
  assert.deepEqual(quota, { groupTemplateIds: ["a", "b"], groupLimit: 7, templateLimit: 1 });
  assert.equal(categoryQuotaFor("z", [], 7), undefined);
});

test("with no daily limit every asset still gets one question a day, so opposites never open together", () => {
  const t = (id: string, coinId: string, comparison: string): PlanTemplate => ({
    id, category: "Digital Assets", sourceId: "coingecko", metric: "price", comparison, closeAfterMinutes: 1440, query: { coinId },
  } as PlanTemplate);
  const templates = [t("btc-up", "bitcoin", "ABOVE"), t("btc-down", "bitcoin", "BELOW"), t("eth-up", "ethereum", "ABOVE"), t("eth-down", "ethereum", "BELOW")];
  for (const day of [0, 1]) {
    const plan = planDailyTemplates(templates, day, UNLIMITED_PER_CATEGORY);
    assert.equal(plan.length, 2);
    assert.equal(new Set(plan.map((template) => (template.query as { coinId: string }).coinId)).size, 2);
  }
});

test("longer markets that ask exact opposites never open together", () => {
  const twins = oppositeTwins(all);
  assert.deepEqual(twins.get("rwapipe-usdy-yield-7d-up")?.map((template) => template.id), ["rwapipe-usdy-yield-7d-down"]);
  assert.deepEqual(twins.get("rwapipe-buidl-total-value-7d-down")?.map((template) => template.id), ["rwapipe-buidl-total-value-7d-up"]);
  // Lines apart (+5% and -5%) and range ladders can both be "no", so they are not opposites.
  for (const id of ["btc-week-above-plus-5", "btc-week-below-minus-5", "range-btc-week-plus-4"]) {
    assert.equal(twins.has(id), false, id);
  }
  const rwa = all.filter((template) => template.category === "RWA");
  for (const day of [20000, 20001]) {
    const ids = new Set(planDailyTemplates(rwa, day, UNLIMITED_PER_CATEGORY).map((template) => template.id));
    for (const pair of ["buidl-total-value", "benji-total-value", "usyc-yield", "usdy-yield", "usdy-total-value"]) {
      const both = [`rwapipe-${pair}-7d-up`, `rwapipe-${pair}-7d-down`].filter((id) => ids.has(id));
      assert.equal(both.length, 1, `${pair}: one of the two on day ${day}`);
    }
  }
});
