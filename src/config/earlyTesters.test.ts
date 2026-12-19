import assert from "node:assert/strict";
import test from "node:test";
import { isAddress } from "viem";
import { EARLY_TESTERS_SNAPSHOT, EARLY_TESTERS_WALLETS } from "./earlyTesters.js";

test("Early Tester snapshot holds valid, lowercase, unique wallet addresses", () => {
  for (const wallet of EARLY_TESTERS_WALLETS) {
    assert.ok(isAddress(wallet), `${wallet} is not a valid address`);
    assert.equal(wallet, wallet.toLowerCase(), `${wallet} must be lowercase`);
  }
  assert.equal(EARLY_TESTERS_SNAPSHOT.size, EARLY_TESTERS_WALLETS.length, "the list has a duplicate wallet");
});
