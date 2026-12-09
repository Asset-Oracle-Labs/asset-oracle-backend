import assert from "node:assert/strict";
import { test } from "node:test";
import type { EvmChainConfig } from "../config/chainRegistry.js";
import { NETWORK } from "../config/network.js";
import { resolveMarketPublicationChain } from "./marketPublicationChain.js";

const assetManager = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const bnbManager = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const chains: EvmChainConfig[] = [
  {
    key: "asset-chain-mainnet", chainId: 42420, name: "Asset Chain Mainnet", environment: "mainnet",
    rpcUrls: ["https://rpc.asset.example"], explorerUrl: "https://scan.asset.example",
    nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 }, confirmations: 3,
    enabled: true, default: true, contracts: { marketManager: assetManager }, tokens: {}, deploymentBlocks: {},
  },
  {
    key: "bnb-smart-chain", chainId: 56, name: "BNB Smart Chain", environment: "mainnet",
    rpcUrls: ["https://rpc.bnb.example"], explorerUrl: "https://scan.bnb.example",
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, confirmations: 15,
    enabled: true, default: false, contracts: { marketManager: bnbManager }, tokens: {}, deploymentBlocks: {},
  },
  {
    key: "disabled-mainnet", chainId: 999, name: "Disabled", environment: "mainnet",
    rpcUrls: ["https://rpc.disabled.example"], explorerUrl: "https://scan.disabled.example",
    nativeCurrency: { name: "X", symbol: "X", decimals: 18 }, confirmations: 3,
    enabled: false, default: false, contracts: { marketManager: assetManager }, tokens: {}, deploymentBlocks: {},
  },
  {
    key: "testnet", chainId: 42421, name: "Testnet", environment: "testnet",
    rpcUrls: ["https://rpc.test.example"], explorerUrl: "https://scan.test.example",
    nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 }, confirmations: 3,
    enabled: true, default: false, contracts: { marketManager: assetManager }, tokens: {}, deploymentBlocks: {},
  },
];

const baseInput = {
  network: NETWORK,
  legacyManager: assetManager,
  legacyRpcUrl: "https://legacy-rpc.example",
  legacyExplorerUrl: "https://legacy-scan.example",
  chains,
};

test("omitted chainId preserves the legacy configured network", () => {
  const result = resolveMarketPublicationChain(baseInput);
  assert.equal(result?.source, "legacy");
  assert.equal(result?.chainId, NETWORK.chainId);
  assert.equal(result?.managerAddress, assetManager);
});

test("explicit Asset Chain and BNB selections resolve only registry addresses and RPCs", () => {
  const asset = resolveMarketPublicationChain({ ...baseInput, requestedChainId: 42420 });
  const bnb = resolveMarketPublicationChain({ ...baseInput, requestedChainId: 56 });
  assert.equal(asset?.source, "registry");
  assert.equal(asset?.managerAddress, assetManager);
  assert.equal(bnb?.chainId, 56);
  assert.equal(bnb?.managerAddress, bnbManager);
  assert.deepEqual(bnb?.rpcUrls, ["https://rpc.bnb.example"]);
  assert.equal(bnb?.explorerUrl, "https://scan.bnb.example");
});

test("explicit current testnet chain resolves through the server-configured manager", () => {
  const result = resolveMarketPublicationChain({ ...baseInput, requestedChainId: NETWORK.chainId });
  assert.equal(result?.source, "legacy");
  assert.equal(result?.chainId, NETWORK.chainId);
  assert.equal(result?.managerAddress, assetManager);
  assert.deepEqual(result?.rpcUrls, ["https://legacy-rpc.example"]);
  assert.equal(result?.explorerUrl, "https://legacy-scan.example");
});

test("malformed, unknown and disabled chain IDs fail closed", () => {
  for (const requestedChainId of ["0", "-1", "56.1", "abc", 0, 1.5, 999, 123456]) {
    assert.equal(resolveMarketPublicationChain({ ...baseInput, requestedChainId }), undefined);
  }
});

test("current testnet remains unavailable when no server-configured manager exists", () => {
  assert.equal(resolveMarketPublicationChain({ ...baseInput, legacyManager: "", requestedChainId: NETWORK.chainId }), undefined);
});

test("explicit secondary chain without a manager deployment is unavailable", () => {
  const withoutManager = chains.map((chain) => chain.chainId === 56 ? { ...chain, contracts: {} } : chain);
  assert.equal(resolveMarketPublicationChain({ ...baseInput, chains: withoutManager, requestedChainId: 56 }), undefined);
});
