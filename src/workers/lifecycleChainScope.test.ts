import { strict as assert } from "node:assert";
import test from "node:test";
import { lifecycleChainScope, proposalsToPublish } from "./lifecycleChainScope.js";

const chains = [
  { chainId: 42420, name: "Asset Chain", enabled: true, default: true },
  { chainId: 56, name: "BNB Smart Chain", enabled: true, default: false },
  { chainId: 8453, name: "Base", enabled: true, default: false },
];

test("single-chain and testnet lifecycle jobs keep their keys and texts", () => {
  const testnet = lifecycleChainScope(chains, { name: "testnet", chainId: 42421, label: "Enugu" });
  assert.equal(testnet.multiChain, false);
  assert.equal(testnet.primary, true);
  assert.equal(testnet.key("reminder:5"), "reminder:5");
  assert.equal(testnet.label("hi"), "hi");
  assert.equal(lifecycleChainScope([chains[0]], { name: "mainnet", chainId: 42420, label: "Asset Chain" }).multiChain, false);
});

test("only the default chain is primary; other chains scope their keys and name the chain", () => {
  const asset = lifecycleChainScope(chains, { name: "mainnet", chainId: 42420, label: "Asset Chain" });
  const bnb = lifecycleChainScope(chains, { name: "mainnet", chainId: 56, label: "BNB" });
  assert.equal(asset.primary, true);
  assert.equal(bnb.primary, false);
  assert.equal(asset.key("reminder:5"), "reminder:5");
  assert.equal(bnb.key("reminder:5"), "chain-56:reminder:5");
  assert.equal(asset.label("vote"), "<b>Asset Chain</b>\nvote");
  assert.equal(bnb.label("vote"), "<b>BNB Smart Chain</b>\nvote");
});

test("disabled chains do not count", () => {
  const scope = lifecycleChainScope([chains[0], { ...chains[1], enabled: false }], { name: "mainnet", chainId: 42420, label: "Asset Chain" });
  assert.equal(scope.multiChain, false);
});

const proposals = [
  { id: "a", status: "APPROVED", onchainTxHash: "0x1", onchainMarketId: "1" },
  { id: "b", status: "APPROVED", onchainTxHash: null, onchainMarketId: null },
  { id: "c", status: "PENDING", onchainTxHash: null, onchainMarketId: null },
];

test("single chain publishes only proposals without the legacy publication", () => {
  assert.deepEqual(proposalsToPublish(proposals, { multiChain: false, primary: true }, null).map((p) => p.id), ["b"]);
});

test("a secondary chain publishes every approved market it does not have yet", () => {
  assert.deepEqual(proposalsToPublish(proposals, { multiChain: true, primary: false }, new Set()).map((p) => p.id), ["a", "b"]);
  assert.deepEqual(proposalsToPublish(proposals, { multiChain: true, primary: false }, new Set(["a"])).map((p) => p.id), ["b"]);
});

test("the default chain still respects the legacy columns", () => {
  assert.deepEqual(proposalsToPublish(proposals, { multiChain: true, primary: true }, new Set()).map((p) => p.id), ["b"]);
});
