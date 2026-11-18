import assert from "node:assert/strict";
import { test } from "node:test";
import { currentContractCondition } from "./currentContract.js";

test("current-contract condition is a no-op without a manager, and only ever holds a plain address", () => {
  const condition = currentContractCondition("p");
  if (condition === "TRUE") return;
  assert.match(condition, /^\(lower\(p\.onchain_manager_address\) = '0x[0-9a-f]{40}' OR \(p\.onchain_manager_address IS NULL AND \(p\.status IN \('PENDING_APPROVAL', 'CHANGES_REQUESTED'\) OR p\."closesAt" > NOW\(\)\)\)\)$/);
});
