import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NETWORK_PROFILES,
  applyCustomChain,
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
    symbol: "USDC", address: "0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF", decimals: 6, stablecoinIndex: 0,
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
    "http://localhost:5173",
  ]) assert.ok(testnet.has(origin), origin);
  // Addresses that no longer serve the testnet app, and the mainnet domain, are not accepted on testnet.
  for (const origin of [
    "https://assetoracleapp.xyz",
    "https://www.assetoracleapp.xyz",
    "https://asset-oracle.vercel.app",
    "https://asset-oracle.onrender.com",
    "https://asset-oracle-bzmn.onrender.com",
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

test("testnet and mainnet startup require an explicit verified manager; mainnet also checks chain ID", () => {
  const manager = "0x1111111111111111111111111111111111111111";
  assert.throws(() => assertNetworkReady({}), /ASSET_ORACLE_MARKET_MANAGER_ADDRESS/);
  assert.throws(() => assertNetworkReady({ ASSET_ORACLE_MARKET_MANAGER_ADDRESS: manager }), /VERIFIED/);
  assert.doesNotThrow(() => assertNetworkReady({
    NETWORK: "testnet", ASSET_ORACLE_MARKET_MANAGER_ADDRESS: manager,
    ASSET_ORACLE_NEW_CONTRACT_VERIFIED: "true",
  }));
  assert.throws(() => assertNetworkReady({ NETWORK: "mainnet" }), /ASSET_ORACLE_MARKET_MANAGER_ADDRESS/);
  assert.throws(() => assertNetworkReady({
    NETWORK: "mainnet", ASSET_CHAIN_ID: "42421", ASSET_ORACLE_MARKET_MANAGER_ADDRESS: manager,
    ASSET_ORACLE_NEW_CONTRACT_VERIFIED: "true",
  }), /does not match/);
  assert.doesNotThrow(() => assertNetworkReady({
    NETWORK: "mainnet", ASSET_ORACLE_MARKET_MANAGER_ADDRESS: manager,
    ASSET_ORACLE_NEW_CONTRACT_VERIFIED: "true",
  }));
});

const CUSTOM = {
  CUSTOM_CHAIN_ID: "8453",
  CUSTOM_CHAIN_NAME: "Example Chain",
  CUSTOM_CHAIN_RPC_URL: "https://rpc.example.org/",
  CUSTOM_CHAIN_EXPLORER_URL: "https://scan.example.org",
  CUSTOM_CHAIN_FEE_TOKEN_ADDRESS: "0x2222222222222222222222222222222222222222",
  CUSTOM_CHAIN_FEE_TOKEN_SYMBOL: "usdc",
  CUSTOM_CHAIN_SITE_URLS: "https://example.assetoracleapp.xyz/",
};

test("no CUSTOM_CHAIN_* variables keeps both Asset Chain profiles exactly as they are", () => {
  assert.deepEqual(getNetworkProfile({}), NETWORK_PROFILES.testnet);
  assert.deepEqual(getNetworkProfile({ NETWORK: "mainnet" }), NETWORK_PROFILES.mainnet);
  assert.equal(NETWORK_PROFILES.testnet.nativeSymbol, "RWA");
  assert.equal(NETWORK_PROFILES.mainnet.customChain, false);
});

test("a complete custom chain replaces the chain settings and keeps testnet or mainnet behaviour", () => {
  const p = getNetworkProfile({ NETWORK: "mainnet", ...CUSTOM, ASSET_CHAIN_RPC_URL: "https://mainnet-rpc.assetchain.org" });
  assert.equal(p.name, "mainnet");
  assert.equal(p.submissionNetwork, "MAINNET");
  assert.equal(p.chainId, 8453);
  assert.equal(p.label, "Example Chain mainnet");
  assert.equal(p.nativeSymbol, "ETH");
  assert.equal(p.customChain, true);
  assert.equal(p.workerKey, "chain-8453");
  assert.deepEqual(p.feeToken, { symbol: "USDC", address: CUSTOM.CUSTOM_CHAIN_FEE_TOKEN_ADDRESS, decimals: null, stablecoinIndex: 0 });
  assert.equal(p.defaultStatsIndexerStartBlock, null);
  assert.deepEqual([...p.corsOrigins], ["https://example.assetoracleapp.xyz"]);
  // An Asset Chain RPC left in the environment is never used for the custom chain.
  assert.equal(getRpcUrl({ ASSET_CHAIN_RPC_URL: "https://mainnet-rpc.assetchain.org" }, p), "https://rpc.example.org");
  assert.equal(applyCustomChain(NETWORK_PROFILES.testnet, { ...CUSTOM, CUSTOM_CHAIN_NATIVE_SYMBOL: "BNB" }).nativeSymbol, "BNB");
});

test("a partial or unsafe custom chain refuses to start", () => {
  const { CUSTOM_CHAIN_FEE_TOKEN_ADDRESS: _omit, ...partial } = CUSTOM;
  assert.throws(() => getNetworkProfile(partial), /incomplete; set CUSTOM_CHAIN_FEE_TOKEN_ADDRESS/);
  assert.throws(() => getNetworkProfile({ ...CUSTOM, CUSTOM_CHAIN_ID: "42420" }), /Asset Chain ID/);
  assert.throws(() => getNetworkProfile({ ...CUSTOM, CUSTOM_CHAIN_RPC_URL: "http://rpc.example.org" }), /https/);
  assert.throws(() => getNetworkProfile({ ...CUSTOM, CUSTOM_CHAIN_FEE_TOKEN_SYMBOL: "DAI" }), /USDC or USDT/);
  assert.throws(() => getNetworkProfile({ ...CUSTOM, CUSTOM_CHAIN_SITE_URLS: "example.org" }), /SITE_URLS/);
});

test("a custom chain needs its own manager address, on testnet and mainnet alike", () => {
  assert.throws(() => assertNetworkReady({ ...CUSTOM }), /ASSET_ORACLE_MARKET_MANAGER_ADDRESS/);
  assert.doesNotThrow(() => assertNetworkReady({ ...CUSTOM, ASSET_ORACLE_MARKET_MANAGER_ADDRESS: "0x3333333333333333333333333333333333333333", ASSET_ORACLE_NEW_CONTRACT_VERIFIED: "true" }));
  assert.throws(() => assertNetworkReady({ NETWORK: "mainnet", ...CUSTOM, ASSET_CHAIN_ID: "42420", ASSET_ORACLE_MARKET_MANAGER_ADDRESS: "0x3333333333333333333333333333333333333333", ASSET_ORACLE_NEW_CONTRACT_VERIFIED: "true" }), /does not match/);
});

test("TESTNET_FEE_TOKEN_ADDRESS accepts only canonical tUSDC; mainnet ignores it", () => {
  const tusdc = "0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF";
  const testnet = getNetworkProfile({ NETWORK: "testnet", TESTNET_FEE_TOKEN_ADDRESS: tusdc } as NodeJS.ProcessEnv);
  assert.equal(testnet.feeToken.address, tusdc);
  assert.equal(testnet.feeToken.decimals, 6);
  assert.equal(testnet.feeToken.symbol, "USDC");
  const mainnet = getNetworkProfile({ NETWORK: "mainnet", TESTNET_FEE_TOKEN_ADDRESS: "0x1111111111111111111111111111111111111111" } as NodeJS.ProcessEnv);
  assert.equal(mainnet.feeToken.address, "0x26E490d30e73c36800788DC6d6315946C4BbEa24");
  assert.equal(getNetworkProfile({ NETWORK: "testnet" } as NodeJS.ProcessEnv).feeToken.address, tusdc);
  assert.throws(() => getNetworkProfile({ NETWORK: "testnet", TESTNET_FEE_TOKEN_ADDRESS: "0xc33741fddEBeA854d265db6F9707900Efb0211a2" } as NodeJS.ProcessEnv), /canonical tUSDC/);
  assert.throws(() => getNetworkProfile({ NETWORK: "testnet", TESTNET_FEE_TOKEN_ADDRESS: "nope" } as NodeJS.ProcessEnv), /canonical tUSDC/);
});
