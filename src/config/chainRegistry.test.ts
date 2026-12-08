import test from "node:test";
import assert from "node:assert/strict";
import { EVM_CHAINS, getDefaultEvmChain, getEnabledEvmChains, getEvmChain, publicEvmChain } from "./chainRegistry.js";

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
