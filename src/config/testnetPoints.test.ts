import assert from "node:assert/strict";
import test from "node:test";
import { isAddress } from "viem";
import { TESTNET_POINTS_ENTRIES, TESTNET_POINTS_SNAPSHOT } from "./testnetPoints.js";

test("testnet points snapshot holds valid, lowercase, unique wallets with whole, positive points", () => {
  for (const [wallet, points] of TESTNET_POINTS_ENTRIES) {
    assert.ok(isAddress(wallet), `${wallet} is not a valid address`);
    assert.equal(wallet, wallet.toLowerCase(), `${wallet} must be lowercase`);
    assert.ok(Number.isInteger(points) && points > 0, `${wallet} must have whole points above zero`);
  }
  assert.equal(TESTNET_POINTS_SNAPSHOT.size, TESTNET_POINTS_ENTRIES.length, "the list has a duplicate wallet");
});
