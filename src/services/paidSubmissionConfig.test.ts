import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSET_ORACLE_TESTNET_TUSDC_ADDRESS, getPaidSubmissionConfig } from "./paidSubmissionConfig.js";

const validEnv: NodeJS.ProcessEnv = {
  ASSET_ORACLE_PAID_SUBMISSIONS_TESTNET_ENABLED: "true",
  ASSET_ORACLE_TESTNET_PAID_SUBMISSION_TREASURY_ADDRESS: "0x1111111111111111111111111111111111111111",
  ASSET_ORACLE_TESTNET_PAID_SUBMISSION_ESCROW_ADDRESS: "0x3333333333333333333333333333333333333333",
  ASSET_ORACLE_TESTNET_RPC_URL: "https://enugu-rpc.assetchain.org",
};

test("testnet paid submissions fail closed without explicit enablement and configured treasury", () => {
  const config = getPaidSubmissionConfig({});
  assert.equal(config.enabled, false);
  assert.equal(config.chainId, 42421);
  assert.equal(config.treasuryAddress, null);
  assert.equal(config.token.address, ASSET_ORACLE_TESTNET_TUSDC_ADDRESS);
  assert.ok(config.disabledReasons.length >= 2);
});

test("testnet config pins the project-approved Enugu USDC address with six decimals", () => {
  const config = getPaidSubmissionConfig(validEnv);
  assert.equal(config.enabled, true);
  assert.equal(config.chainId, 42421);
  assert.equal(config.token.address, ASSET_ORACLE_TESTNET_TUSDC_ADDRESS);
  assert.equal(config.token.decimals, 6);
});

test("missing treasury fails closed", () => {
  const missingTreasury = getPaidSubmissionConfig({
    ...validEnv,
    ASSET_ORACLE_TESTNET_PAID_SUBMISSION_TREASURY_ADDRESS: "",
  });
  assert.equal(missingTreasury.enabled, false);
  assert.equal(missingTreasury.treasuryAddress, null);
});

test("mainnet activation variables cannot enable testnet payments by themselves", () => {
  const config = getPaidSubmissionConfig({
    ASSET_ORACLE_PAID_SUBMISSIONS_MAINNET_ENABLED: "true",
  });
  assert.equal(config.enabled, false);
  assert.equal(config.token.address, ASSET_ORACLE_TESTNET_TUSDC_ADDRESS);
});

test("mainnet config pins USDT and stays disabled until decimals are read on-chain", () => {
  const env: NodeJS.ProcessEnv = {
    NETWORK: "mainnet",
    ASSET_ORACLE_PAID_SUBMISSIONS_MAINNET_ENABLED: "true",
    ASSET_ORACLE_MAINNET_PAID_SUBMISSION_TREASURY_ADDRESS: "0x1111111111111111111111111111111111111111",
    ASSET_ORACLE_MAINNET_PAID_SUBMISSION_ESCROW_ADDRESS: "0x3333333333333333333333333333333333333333",
  };
  const unread = getPaidSubmissionConfig(env, { feeTokenDecimals: null });
  assert.equal(unread.enabled, false);
  assert.equal(unread.chainId, 42420);
  assert.equal(unread.network, "MAINNET");
  assert.equal(unread.token.symbol, "USDT");
  assert.equal(unread.token.address, "0x26E490d30e73c36800788DC6d6315946C4BbEa24");
  const read = getPaidSubmissionConfig(env, { feeTokenDecimals: 18 });
  assert.equal(read.enabled, true);
  assert.equal(read.token.decimals, 18);
  assert.equal(read.rpcUrl, "https://mainnet-rpc.assetchain.org");
});

test("testnet secrets cannot enable mainnet payments", () => {
  const config = getPaidSubmissionConfig({ ...validEnv, NETWORK: "mainnet" }, { feeTokenDecimals: 6 });
  assert.equal(config.enabled, false);
  assert.equal(config.treasuryAddress, null);
  assert.equal(config.escrowAddress, null);
});
