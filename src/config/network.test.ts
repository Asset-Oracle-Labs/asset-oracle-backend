import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NETWORK_PROFILES,
  assertNetworkReady,
  getAllowedOrigins,
  getNetworkProfile,
  getPaymentConfirmations,
  getRpcUrl,
  proposalFeeAtomic,
  resolveNetworkName,
} from "./network.js";

test("NETWORK defaults to testnet and rejects unknown values", () => {
  assert.equal(resolveNetworkName({}), "testnet");
  assert.equal(resolveNetworkName({ NETWORK: " Mainnet " }), "mainnet");
  assert.throws(() => resolveNetworkName({ NETWORK: "goerli" }), /Unsupported NETWORK/);
});

test("testnet profile keeps the live Enugu values", () => {
  const p = getNetworkProfile({});
  assert.equal(p.chainId, 42421);
  assert.equal(p.defaultRpcUrl, "https://enugu-rpc.assetchain.org");
  assert.equal(p.explorerUrl, "https://scan-testnet.assetchain.org");
  assert.equal(p.workerKey, "enugu");
  assert.equal(p.submissionNetwork, "TESTNET");
  assert.deepEqual(p.feeToken, {
    symbol: "USDC", address: "0xc33741fddEBeA854d265db6F9707900Efb0211a2", decimals: 6, stablecoinIndex: 0,
  });
  assert.equal(proposalFeeAtomic(6, p), 10_000_000n);
  assert.equal(p.defaultStatsIndexerStartBlock, 4_502_688n);
});

test("mainnet profile uses chain 42420 and USDT with decimals read on-chain", () => {
  const p = NETWORK_PROFILES.mainnet;
  assert.equal(p.chainId, 42420);
  assert.equal(p.defaultRpcUrl, "https://mainnet-rpc.assetchain.org");
  assert.equal(p.explorerUrl, "https://scan.assetchain.org");
  assert.equal(p.feeToken.symbol, "USDT");
  assert.equal(p.feeToken.address, "0x26E490d30e73c36800788DC6d6315946C4BbEa24");
  assert.equal(p.feeToken.decimals, null);
  assert.equal(p.feeToken.stablecoinIndex, 1);
  assert.equal(p.defaultStatsIndexerStartBlock, null);
  assert.equal(proposalFeeAtomic(18, p), 10n * 10n ** 18n);
});

test("CORS allow-list comes from the selected network", () => {
  const testnet = getAllowedOrigins({}, NETWORK_PROFILES.testnet);
  for (const origin of [
    "https://testnet.assetoracleapp.xyz",
    "https://asset-oracle-bzmn.onrender.com",
    "http://localhost:5173",
  ]) assert.ok(testnet.has(origin), origin);
  // Addresses that no longer serve the testnet app, and the mainnet domain, are not accepted on testnet.
  for (const origin of [
    "https://assetoracleapp.xyz",
    "https://www.assetoracleapp.xyz",
    "https://asset-oracle.vercel.app",
    "https://asset-oracle.onrender.com",
  ]) assert.ok(!testnet.has(origin), origin);

  const mainnet = getAllowedOrigins({ FRONTEND_URL: "https://staging.example/" }, NETWORK_PROFILES.mainnet);
  assert.deepEqual([...mainnet].sort(), [
    "https://assetoracleapp.xyz",
    "https://staging.example",
    "https://www.assetoracleapp.xyz",
  ]);
  assert.ok(!mainnet.has("https://testnet.assetoracleapp.xyz"));
  assert.ok(!mainnet.has("https://asset-oracle-bzmn.onrender.com"));
});

test("RPC and confirmations are read per network", () => {
  assert.equal(getRpcUrl({}, NETWORK_PROFILES.mainnet), "https://mainnet-rpc.assetchain.org");
  assert.equal(getRpcUrl({ ASSET_CHAIN_RPC_URL: "https://custom" }, NETWORK_PROFILES.mainnet), "https://custom");
  assert.equal(getPaymentConfirmations({ ASSET_ORACLE_TESTNET_PAYMENT_CONFIRMATIONS: "5" }, NETWORK_PROFILES.testnet), 5);
  assert.equal(getPaymentConfirmations({ ASSET_ORACLE_TESTNET_PAYMENT_CONFIRMATIONS: "5" }, NETWORK_PROFILES.mainnet), 2);
});

test("mainnet start-up guard requires its own manager and matching chain ID; testnet is unchanged", () => {
  assert.doesNotThrow(() => assertNetworkReady({}));
  assert.doesNotThrow(() => assertNetworkReady({ ASSET_CHAIN_ID: "42421" }));
  assert.throws(() => assertNetworkReady({ NETWORK: "mainnet" }), /ASSET_ORACLE_MARKET_MANAGER_ADDRESS/);
  assert.throws(() => assertNetworkReady({
    NETWORK: "mainnet", ASSET_CHAIN_ID: "42421",
    ASSET_ORACLE_MARKET_MANAGER_ADDRESS: "0x1111111111111111111111111111111111111111",
  }), /does not match/);
  assert.doesNotThrow(() => assertNetworkReady({
    NETWORK: "mainnet", ASSET_ORACLE_MARKET_MANAGER_ADDRESS: "0x1111111111111111111111111111111111111111",
  }));
});
