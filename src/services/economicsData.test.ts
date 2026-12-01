import assert from "node:assert/strict";
import test from "node:test";
import { fredLatestDated, imfYearDated, worldBankLatestDated } from "./economicsData.js";

test("FRED: skips days without a value and keeps the observation date; negative values allowed", () => {
  const data = { observations: [
    { date: "2026-11-27", value: "." },
    { date: "2026-11-26", value: "4.12" },
    { date: "2026-11-25", value: "4.10" },
  ] };
  assert.deepEqual(fredLatestDated(data), { value: 4.12, observedAt: "2026-11-26T00:00:00.000Z" });
  assert.deepEqual(fredLatestDated({ observations: [{ date: "2026-11-26", value: "-0.35" }] }), { value: -0.35, observedAt: "2026-11-26T00:00:00.000Z" });
  assert.equal(fredLatestDated({ observations: [{ date: "2026-11-26", value: "." }] }), null);
  assert.equal(fredLatestDated(null), null);
});

test("World Bank: the most recent non-empty year, dated 1 January", () => {
  const data = [{ page: 1 }, [{ indicator: { id: "NY.GDP.MKTP.KD.ZG" }, country: { id: "NG" }, date: "2025", value: 3.41 }]];
  assert.deepEqual(worldBankLatestDated(data), { value: 3.41, observedAt: "2025-01-01T00:00:00.000Z" });
  assert.equal(worldBankLatestDated([{ message: [{ key: "Invalid value" }] }]), null);
  assert.equal(worldBankLatestDated([{}, [{ date: "2025", value: null }]]), null);
});

test("IMF DataMapper: one year's figure for one country", () => {
  const data = { values: { NGDP_RPCH: { NGA: { "2025": 3.9, "2026": 4.0999999999999996447286321199499070644378662109375 } } } };
  assert.deepEqual(imfYearDated(data, "NGDP_RPCH", "NGA", 2026), { value: 4.1, observedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(imfYearDated(data, "NGDP_RPCH", "NGA", 2030), null);
  assert.equal(imfYearDated(data, "PCPIPCH", "NGA", 2026), null);
  assert.equal(imfYearDated({}, "NGDP_RPCH", "NGA", 2026), null);
});
