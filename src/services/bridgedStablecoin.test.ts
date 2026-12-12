import { strict as assert } from "node:assert";
import { test } from "node:test";
import { BASE_STAKE_CAPS, bridgedUsdtNote, chainStakeCaps, isBridgedUsdtChain } from "./bridgedStablecoin.js";
import { influenceRoom } from "./influenceableMarkets.js";

test("full audit N6: Base stakes are capped at 50 a wallet and 500 a market, and the bridged token is named", () => {
  assert.equal(isBridgedUsdtChain(8453), true);
  assert.equal(isBridgedUsdtChain(56), false);
  assert.equal(isBridgedUsdtChain(42420), false);
  assert.deepEqual(chainStakeCaps(8453), { maxStakePerWallet: 50, maxPool: 500 });
  assert.equal(chainStakeCaps(56), null);
  assert.equal(influenceRoom(BASE_STAKE_CAPS, 45, 100), 5);
  assert.equal(influenceRoom(BASE_STAKE_CAPS, 0, 500), 0);
  assert.match(bridgedUsdtNote("USDT"), /Tether doesn't issue or redeem it on Base/);
});
