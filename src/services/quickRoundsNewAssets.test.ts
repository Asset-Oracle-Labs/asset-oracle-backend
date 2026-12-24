import { strict as assert } from "node:assert";
import test from "node:test";
import { binanceUrl, coinbaseUrl, configuredQuickAssets, krakenUrl, QUICK_ASSET_LIST, QUICK_ASSETS } from "./quickRoundsPrice.js";

// Owner, 22 Dec 2026: Zcash, Hyperliquid (HYPE) and XRP join the 5-minute Quick Rounds, one contract each.
test("Zcash, HYPE and XRP are Quick Rounds assets with their own contract setting and exchange pairs", () => {
  assert.equal(QUICK_ASSETS.ZEC.name, "Zcash");
  assert.equal(QUICK_ASSETS.ZEC.envAddress, "QUICK_ROUNDS_ZEC_ADDRESS");
  assert.equal(QUICK_ASSETS.HYPE.envAddress, "QUICK_ROUNDS_HYPE_ADDRESS");
  assert.equal(QUICK_ASSETS.XRP.envAddress, "QUICK_ROUNDS_XRP_ADDRESS");
  assert.match(binanceUrl(1_800_000_000, "ZEC"), /symbol=ZECUSDT/);
  assert.match(krakenUrl(1_800_000_000, "XRP"), /pair=XRPUSD/);
  assert.match(coinbaseUrl(1_800_000_000, "HYPE"), /HYPE-USD/);
  assert.equal(QUICK_ASSET_LIST, "BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE, XRP or PI");
});

test("a new asset is switched on only once its contract address is set", () => {
  const address = "0x" + "1".repeat(40);
  assert.deepEqual(configuredQuickAssets({ QUICK_ROUNDS_ADDRESS: address } as NodeJS.ProcessEnv).map((item) => item.asset), ["BTC"]);
  assert.deepEqual(
    configuredQuickAssets({ QUICK_ROUNDS_ADDRESS: address, QUICK_ROUNDS_ZEC_ADDRESS: address, QUICK_ROUNDS_HYPE_ADDRESS: address, QUICK_ROUNDS_XRP_ADDRESS: address } as NodeJS.ProcessEnv).map((item) => item.asset),
    ["BTC", "ZEC", "HYPE", "XRP"],
  );
});
