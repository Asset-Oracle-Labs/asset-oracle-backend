import assert from "node:assert/strict";
import { test } from "node:test";
import { createPaidSubmissionQuote } from "./paidSubmissionQuote.js";
import type { PaidSubmissionConfig } from "./paidSubmissionConfig.js";

const config: PaidSubmissionConfig = {
  enabled: true,
  network: "TESTNET",
  chainId: 42421,
  rpcUrl: "https://enugu-rpc.assetchain.org",
  treasuryAddress: "0x1111111111111111111111111111111111111111",
  escrowAddress: "0x3333333333333333333333333333333333333333",
  token: { symbol: "USDC", address: "0x2222222222222222222222222222222222222222", decimals: 6 },
  disabledReasons: [],
};

test("creates an exact 10 USDC testnet quote in atomic units with expiry", () => {
  const quote = createPaidSubmissionQuote({ token: "USDC", nowMs: 1_000_000, config });
  assert.equal(quote.network, "TESTNET");
  assert.equal(quote.chainId, 42421);
  assert.equal(quote.token, "USDC");
  assert.equal(quote.amountAtomic, "10000000");
  assert.equal(quote.tokenDecimals, 6);
  assert.equal(quote.rateSource, "fixed-usdc-testnet-fee");
  assert.equal(quote.expiresAtMs, 1_120_000);
  assert.equal(quote.tokenAddress, config.token.address);
});

test("rejects a quote when testnet payment configuration is disabled", () => {
  assert.throws(() => createPaidSubmissionQuote({
    token: "USDC", nowMs: 1_000_000, config: { ...config, enabled: false },
  }), /disabled/);
});

test("rejects a token other than the network's fee token", () => {
  assert.throws(() => createPaidSubmissionQuote({ token: "USDT", nowMs: 1_000_000, config }), /Only USDC/);
});

test("mainnet quote uses on-chain decimals for the 10 USDT fee", () => {
  const mainnet: PaidSubmissionConfig = {
    ...config,
    network: "MAINNET",
    chainId: 42420,
    token: { symbol: "USDT", address: "0x26E490d30e73c36800788DC6d6315946C4BbEa24", decimals: 18 },
  };
  const quote = createPaidSubmissionQuote({ token: "USDT", nowMs: 1_000_000, config: mainnet });
  assert.equal(quote.network, "MAINNET");
  assert.equal(quote.amountAtomic, "10000000000000000000");
  assert.equal(quote.tokenDecimals, 18);
  assert.equal(quote.rateSource, "fixed-usdt-mainnet-fee");
  assert.throws(() => createPaidSubmissionQuote({
    token: "USDT", nowMs: 1_000_000, config: { ...mainnet, token: { ...mainnet.token, decimals: null } },
  }), /decimals/);
});
