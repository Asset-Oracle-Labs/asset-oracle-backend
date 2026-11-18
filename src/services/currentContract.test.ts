import assert from "node:assert/strict";
import { test } from "node:test";
import { currentContractCondition } from "./currentContract.js";

test("current-contract condition is a no-op without a manager, and only ever holds a plain address", () => {
  const condition = currentContractCondition("p");
  if (condition === "TRUE") return;
  assert.match(condition, /^\(lower\(p\.onchain_manager_address\) = '0x[0-9a-f]{40}' OR \(p\.onchain_manager_address IS NULL AND \(p\.status IN \('PENDING_APPROVAL', 'CHANGES_REQUESTED'\) OR p\."closesAt" > NOW\(\)\)\)\)$/);
});

test("market-number lookups are limited to the named contract, then the current one", async () => {
  const { managerScope } = await import("./currentContract.js");
  const named = "0x1Cdc838bfF36b3AF7b4AF0243bc01F3c3aE319D3";
  const current = "0x26E490d30e73c36800788DC6d6315946C4BbEa24";
  assert.deepEqual(managerScope(named, current, 2), { sql: " AND lower(onchain_manager_address) = lower($2)", values: [named] });
  assert.deepEqual(managerScope("not-an-address", current, 3).values, [current]);
  assert.deepEqual(managerScope(undefined, "", 2), { sql: "", values: [] });
  assert.deepEqual(managerScope(["0x1"], undefined, 2), { sql: "", values: [] });
});
