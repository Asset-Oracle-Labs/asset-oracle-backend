import test from "node:test";
import assert from "node:assert/strict";
import { resolveRequestChain } from "./requestChain.js";
import type { EvmChainConfig } from "./chainRegistry.js";
import { NETWORK } from "./network.js";

const chain = (chainId: number, key: string, isDefault = false, enabled = true, environment: "mainnet" | "testnet" = "mainnet"): EvmChainConfig => ({
  key, chainId, name: key, environment, rpcUrls: ["https://rpc.example.test"],
  explorerUrl: "https://explorer.example.test",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  confirmations: 3, enabled, default: isDefault, contracts: {}, tokens: {}, deploymentBlocks: {},
});

const registry = [
  chain(42420, "asset-chain", true),
  chain(56, "bnb-smart-chain"),
  chain(8453, "base"),
  chain(97, "bnb-testnet", false, true, "testnet"),
  chain(137, "disabled-chain", false, false),
] as const;

test("missing chainId resolves to the configured mainnet default", () => {
  const result = resolveRequestChain({}, registry, { name: "mainnet", chainId: 1 });
  assert.equal(result.chainId, 42420);
  assert.equal(result.source, "default");
});

test("query, body and header can select an enabled mainnet chain", () => {
  assert.equal(resolveRequestChain({ query: { chainId: "56" } }, registry).chain.key, "bnb-smart-chain");
  assert.equal(resolveRequestChain({ body: { chainId: 8453 } }, registry).chain.key, "base");
  assert.equal(resolveRequestChain({ header: "56" }, registry).chain.key, "bnb-smart-chain");
});

test("matching chainId values across request locations are accepted", () => {
  const result = resolveRequestChain({ query: { chainId: "56" }, body: { chainId: 56 }, header: "56" }, registry);
  assert.equal(result.chainId, 56);
});

test("conflicting chainId values are rejected", () => {
  assert.throws(
    () => resolveRequestChain({ query: { chainId: "56" }, body: { chainId: 8453 } }, registry),
    /Conflicting chainId/,
  );
});

test("malformed, fractional, zero and unsafe chain IDs are rejected", () => {
  for (const value of ["0", "-1", "56.5", "0x38", "56abc", ""]) {
    assert.throws(() => resolveRequestChain({ query: { chainId: value } }, registry), /Invalid chainId/);
  }
  assert.throws(() => resolveRequestChain({ query: { chainId: Number.MAX_SAFE_INTEGER + 1 } }, registry), /Invalid chainId/);
});

test("unknown, disabled and unrelated testnet chains are rejected", () => {
  for (const chainId of ["1", "137", "97"]) {
    assert.throws(() => resolveRequestChain({ query: { chainId } }, registry), /Unsupported or disabled mainnet/);
  }
});

test("a missing mainnet default fails closed", () => {
  assert.throws(
    () => resolveRequestChain({}, [chain(56, "bnb-smart-chain")], { name: "mainnet", chainId: 1 }),
    /No enabled default mainnet/,
  );
});

test("a testnet deployment keeps its own chain as the default when registry contains mainnets only", () => {
  const testnetChainId = NETWORK.chainId + 1;
  const mainnetOnly = registry.filter((item) => item.environment === "mainnet");
  const result = resolveRequestChain({}, mainnetOnly, { name: "testnet", chainId: testnetChainId });
  assert.equal(result.chainId, testnetChainId);
  assert.equal(result.chain.environment, "testnet");
  assert.equal(result.source, "default");
});

test("the configured deployment testnet is accepted when explicitly requested", () => {
  const testnetChainId = NETWORK.chainId + 1;
  const result = resolveRequestChain({ query: { chainId: String(testnetChainId) } }, registry, { name: "testnet", chainId: testnetChainId });
  assert.equal(result.chainId, testnetChainId);
  assert.equal(result.chain.environment, "testnet");
  assert.equal(result.source, "request");
});
