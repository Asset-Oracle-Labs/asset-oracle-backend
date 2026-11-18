import assert from "node:assert/strict";
import { test } from "node:test";
import { currentContractCondition } from "./currentContract.js";

test("current-contract condition is a no-op when no manager is configured, and never contains unsafe text", () => {
  const condition = currentContractCondition("p");
  if (condition === "TRUE") return;
  assert.match(condition, /^\(p\.onchain_manager_address IS NULL OR lower\(p\.onchain_manager_address\) = '0x[0-9a-f]{40}'\)$/);
});
