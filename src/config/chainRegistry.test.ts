import test from "node:test";
import assert from "node:assert/strict";
import { EVM_CHAINS, getDefaultEvmChain, getEnabledEvmChains, getEvmChain, parseEvmChainRegistry, publicEvmChain } from "./chainRegistry.js";

const chain = (key: string, chainId: number, isDefault = false) => ({
  key, chainId, name: key, environment: "mainnet", rpcUrls: ["https://rpc.example.test"],
  explorerUrl: "https://explorer.example.test", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  confirmations: 3, enabled: true, default: isDefault, contracts: {},
  tokens: { USDC: { address: "0x0000000000000000000000000000000000000001", decimals: 6 } },
  deploymentBlocks: {},
});

test("legacy deployment remains available as one default EVM chain", () => {
  const chains = getEnabledEvmChains();
  assert.equal(chains.length, 1);
  assert.equal(getDefaultEvmChain().chainId, chains[0].chainId);
  assert.equal(getEvmChain(chains[0].chainId)?.key, chains[0].key);
});

test("public chain metadata never exposes RPC URLs", () => {
  const published = publicEvmChain(EVM_CHAINS[0]);
  assert.equal("rpcUrls" in published, false);
  assert.equal(published.chainId, EVM_CHAINS[0].chainId);
});

test("registry accepts multiple unique EVM chains with one default", () => {
  const chains = parseEvmChainRegistry(JSON.stringify([chain("asset-chain", 42420, true), chain("bnb-smart-chain", 56)]));
  assert.equal(chains.length, 2);
  assert.equal(chains.find((item) => item.chainId === 56)?.key, "bnb-smart-chain");
});

test("registry rejects duplicate chain IDs", () => {
  assert.throws(
    () => parseEvmChainRegistry(JSON.stringify([chain("asset-chain", 42420, true), chain("another-chain", 42420)])),
    /Duplicate EVM chainId/,
  );
});

test("registry rejects multiple or missing defaults", () => {
  assert.throws(() => parseEvmChainRegistry(JSON.stringify([chain("one-chain", 1)])), /exactly one enabled default/);
  assert.throws(() => parseEvmChainRegistry(JSON.stringify([chain("one-chain", 1, true), chain("two-chain", 2, true)])), /exactly one enabled default/);
});

test("registry rejects non-HTTPS RPC URLs and malformed token addresses", () => {
  const insecure = chain("bad-chain", 77, true);
  insecure.rpcUrls = ["http://rpc.example.test"];
  assert.throws(() => parseEvmChainRegistry(JSON.stringify([insecure])), /must use HTTPS/);
  const malformed = chain("bad-token", 78, true);
  malformed.tokens.USDC.address = "not-an-address";
  assert.throws(() => parseEvmChainRegistry(JSON.stringify([malformed])), /Invalid bad-token.tokens.USDC address/);
});

test("multi-chain registry rejects non-mainnet environments", () => {
  const testnet = chain("not-mainnet", 42421, true);
  testnet.environment = "testnet";
  assert.throws(
    () => parseEvmChainRegistry(JSON.stringify([testnet])),
    /Only mainnet EVM chains are supported/,
  );
});
