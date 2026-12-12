import test from "node:test";
import assert from "node:assert/strict";
import { MIN_BATCH_SIZE, nextBatchSize, publicIndexerError } from "./indexerBatch.js";

test("a refused block range is halved down to the minimum and grows back after a success", () => {
  assert.equal(nextBatchSize(1_000n, false, 1_000n), 500n);
  assert.equal(nextBatchSize(15n, false, 1_000n), MIN_BATCH_SIZE);
  assert.equal(nextBatchSize(MIN_BATCH_SIZE, false, 1_000n), MIN_BATCH_SIZE);
  assert.equal(nextBatchSize(500n, true, 1_000n), 1_000n);
  assert.equal(nextBatchSize(800n, true, 1_000n), 1_000n);
});

test("an indexer error is shown without the RPC address, which can hold a provider key", () => {
  const error = Object.assign(new Error("long"), { shortMessage: "HTTP request failed.\nURL: https://rpc.example/key123" });
  assert.equal(publicIndexerError(error), "HTTP request failed.");
  assert.equal(publicIndexerError(new Error("limit exceeded at https://rpc.example/v2/key123 now")), "limit exceeded at [rpc] now");
  assert.equal(publicIndexerError("nope"), "Unknown error");
});
