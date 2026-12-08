import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:5432/test";

const { parseStartBlockOverrides, resolveIndexerStartBlock } = await import("./assetChainIndexer.js");

test("indexer start block prefers explicit chain registry configuration", () => {
  const start = resolveIndexerStartBlock(
    { chainId: 56, deploymentBlocks: { indexer: 12345 } },
    { "56": 999 },
  );
  assert.equal(start, 12345n);
});

test("indexer start block accepts a chain-ID override", () => {
  const start = resolveIndexerStartBlock(
    { chainId: 8453, deploymentBlocks: {} },
    { "8453": 7654321 },
  );
  assert.equal(start, 7654321n);
});

test("legacy Asset Chain start block remains supported", () => {
  const start = resolveIndexerStartBlock(
    { chainId: 42420, deploymentBlocks: {} },
    {},
    "987654",
  );
  assert.equal(start, 987654n);
});

test("indexer does not guess a start block for other chains", () => {
  assert.equal(resolveIndexerStartBlock({ chainId: 56, deploymentBlocks: {} }, {}), null);
});

test("indexer start block overrides validate JSON and block heights", () => {
  assert.deepEqual(parseStartBlockOverrides('{"56":123,"8453":456}'), { "56": 123, "8453": 456 });
  assert.throws(() => parseStartBlockOverrides("{"), /must be valid JSON/);
  assert.throws(() => parseStartBlockOverrides('{"56":-1}'), /Invalid start block/);
  assert.throws(() => parseStartBlockOverrides('{"not-a-chain":10}'), /Invalid chain ID/);
});
