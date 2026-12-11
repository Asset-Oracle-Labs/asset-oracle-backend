import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { activityFromRows } = await import("./marketActivity.js");
const { publicJobRows } = await import("./publicStatus.js");

test("activity joins stake and comment counts per on-chain market", () => {
  const activity = activityFromRows(
    [
      { market_id: "12", stakes: "5", stakes_24h: "2", last_stake_at: new Date("2026-12-11T10:00:00Z") },
      { market_id: "7", stakes: "1", stakes_24h: "0", last_stake_at: "2026-12-01T08:00:00Z" },
    ],
    [{ market_id: "12", comments: "3" }, { market_id: "30", comments: "1" }],
  );
  assert.deepEqual(activity["12"], { stakes: 5, stakes24h: 2, lastStakeAt: "2026-12-11T10:00:00.000Z", comments: 3 });
  assert.deepEqual(activity["7"], { stakes: 1, stakes24h: 0, lastStakeAt: "2026-12-01T08:00:00.000Z", comments: 0 });
  // A market with comments but no stakes still shows up.
  assert.deepEqual(activity["30"], { stakes: 0, stakes24h: 0, lastStakeAt: null, comments: 1 });
});

test("status page shows each chain's settle job and hides the old single one", () => {
  const rows = publicJobRows(["evidence", "lifecycle", "lifecycle-asset-chain", "lifecycle-base"], { "asset-chain": "Asset Chain", base: "Base" });
  assert.deepEqual(rows.map((row) => row.info.name), [
    "Collecting evidence",
    "Closing and settling markets (Asset Chain)",
    "Closing and settling markets (Base)",
  ]);
  // One chain (testnet): the single job keeps its plain name.
  assert.deepEqual(publicJobRows(["lifecycle"]).map((row) => row.info.name), ["Closing and settling markets"]);
  // An unknown chain key is shown as the key.
  assert.deepEqual(publicJobRows(["lifecycle-bnb-smart-chain"]).map((row) => row.info.name), ["Closing and settling markets (bnb-smart-chain)"]);
});
