import test from "node:test";
import assert from "node:assert/strict";
import { resolveValidatorEvidenceChain } from "./validatorEvidenceChain.js";
import type { EvmChainConfig } from "../config/chainRegistry.js";

const chain = (chainId: number, key: string, isDefault = false, environment: "mainnet" | "testnet" = "mainnet"): EvmChainConfig => ({
  key, chainId, name: key, environment, rpcUrls: ["https://rpc.example.test"], explorerUrl: "https://explorer.example.test",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, confirmations: 3, enabled: true, default: isDefault,
  contracts: {}, tokens: {}, deploymentBlocks: {},
});
const registry = [chain(42420, "asset-chain", true), chain(56, "bnb"), chain(8453, "base"), chain(42421, "asset-chain-testnet", false, "testnet")];

test("testnet validator evidence keeps the configured testnet default", () => {
  assert.equal(resolveValidatorEvidenceChain({}, registry, { name: "testnet", chainId: 42421 }).chainId, 42421);
});

test("mainnet validator evidence resolves the default and explicit enabled chains", () => {
  assert.equal(resolveValidatorEvidenceChain({}, registry, { name: "mainnet", chainId: 42420 }).chainId, 42420);
  assert.equal(resolveValidatorEvidenceChain({ query: { chainId: "56" } }, registry, { name: "mainnet", chainId: 42420 }).chainId, 56);
  assert.equal(resolveValidatorEvidenceChain({ body: { chainId: 8453 } }, registry, { name: "mainnet", chainId: 42420 }).chainId, 8453);
});

test("validator evidence rejects conflicting and testnet mainnet selections", () => {
  assert.throws(() => resolveValidatorEvidenceChain({ query: { chainId: "56" }, header: "8453" }, registry, { name: "mainnet", chainId: 42420 }), /Conflicting chainId/);
  assert.throws(() => resolveValidatorEvidenceChain({ query: { chainId: "42421" } }, registry, { name: "mainnet", chainId: 42420 }), /Unsupported or disabled mainnet/);
});
