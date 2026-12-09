import test from "node:test";
import assert from "node:assert/strict";
import { resolveVerifyChain } from "./verifyChain.js";
import type { EvmChainConfig } from "../config/chainRegistry.js";

const chain = (chainId: number, key: string, isDefault = false, environment: "mainnet" | "testnet" = "mainnet"): EvmChainConfig => ({
  key, chainId, name: key, environment, rpcUrls: ["https://rpc.example.test"], explorerUrl: "https://explorer.example.test",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, confirmations: 3, enabled: true, default: isDefault,
  contracts: {}, tokens: {}, deploymentBlocks: {},
});
const registry = [chain(42420, "asset-chain", true), chain(56, "bnb"), chain(8453, "base"), chain(42421, "asset-chain-testnet", false, "testnet")];

test("Verify keeps the existing testnet pilot as the default on testnet deployments", () => {
  const result = resolveVerifyChain({}, registry, { name: "testnet", chainId: 42421 });
  assert.equal(result.chainId, 42421);
  assert.equal(result.chain.environment, "testnet");
});

test("Verify mainnet requests use the configured EVM default", () => {
  const result = resolveVerifyChain({}, registry, { name: "mainnet", chainId: 42420 });
  assert.equal(result.chainId, 42420);
  assert.equal(result.chain.environment, "mainnet");
});

test("Verify accepts enabled mainnet chain selection from query, body or header", () => {
  assert.equal(resolveVerifyChain({ query: { chainId: "56" } }, registry, { name: "mainnet", chainId: 42420 }).chainId, 56);
  assert.equal(resolveVerifyChain({ body: { chainId: 8453 } }, registry, { name: "mainnet", chainId: 42420 }).chainId, 8453);
  assert.equal(resolveVerifyChain({ header: "56" }, registry, { name: "mainnet", chainId: 42420 }).chainId, 56);
});

test("Verify accepts only the configured testnet when the deployment is testnet", () => {
  assert.equal(resolveVerifyChain({ body: { chainId: 42421 } }, registry, { name: "testnet", chainId: 42421 }).source, "request");
  assert.throws(() => resolveVerifyChain({ body: { chainId: 42420 } }, registry, { name: "testnet", chainId: 42421 }), /Only the configured testnet/);
});

test("Verify rejects conflicting or unsupported chain selections", () => {
  assert.throws(() => resolveVerifyChain({ query: { chainId: "56" }, header: "8453" }, registry, { name: "mainnet", chainId: 42420 }), /Conflicting chainId/);
  assert.throws(() => resolveVerifyChain({ query: { chainId: "42421" } }, registry, { name: "mainnet", chainId: 42420 }), /Unsupported or disabled mainnet/);
});
