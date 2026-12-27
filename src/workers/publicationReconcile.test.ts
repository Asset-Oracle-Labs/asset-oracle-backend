import { test } from "node:test";
import assert from "node:assert/strict";
import { isNotFoundError, readAllInBatches, recordedPublicationAction } from "./publicationReconcile.js";

test("a mined publication is read from its receipt, a reverted one is closed", () => {
  assert.equal(recordedPublicationAction({ receipt: "success", transaction: "unknown", walletIdle: false }), "recover-from-receipt");
  assert.equal(recordedPublicationAction({ receipt: "reverted", transaction: "unknown", walletIdle: false }), "mark-reverted");
});

test("a dropped transaction is closed only when the node has neither it nor its receipt and nothing is pending", () => {
  assert.equal(recordedPublicationAction({ receipt: "missing", transaction: "missing", walletIdle: true }), "mark-dropped");
  assert.equal(recordedPublicationAction({ receipt: "missing", transaction: "missing", walletIdle: false }), "wait");
  assert.equal(recordedPublicationAction({ receipt: "missing", transaction: "known", walletIdle: true }), "wait");
  assert.equal(recordedPublicationAction({ receipt: "missing", transaction: "unknown", walletIdle: true }), "wait");
  assert.equal(recordedPublicationAction({ receipt: "unknown", transaction: "missing", walletIdle: true }), "wait");
});

test("only viem's not-found errors count as not found, also when wrapped", () => {
  const notFound = Object.assign(new Error("Transaction receipt could not be found"), { name: "TransactionReceiptNotFoundError" });
  assert.equal(isNotFoundError(notFound, "TransactionReceiptNotFoundError"), true);
  assert.equal(isNotFoundError(new Error("wrapped", { cause: notFound }), "TransactionReceiptNotFoundError"), true);
  assert.equal(isNotFoundError(notFound, "TransactionNotFoundError"), false);
  assert.equal(isNotFoundError(new Error("fetch failed"), "TransactionReceiptNotFoundError"), false);
  assert.equal(isNotFoundError(undefined, "TransactionNotFoundError"), false);
});

test("every market is read once, in id order, a batch at a time", async () => {
  let inFlight = 0;
  let most = 0;
  const seen: number[] = [];
  const rows = await readAllInBatches(45, async (id) => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    seen.push(id);
    return id * 10;
  }, 20);
  assert.equal(rows.length, 45);
  assert.deepEqual(rows, Array.from({ length: 45 }, (_, index) => (index + 1) * 10));
  assert.equal(new Set(seen).size, 45);
  assert.ok(most <= 20 && most > 1);
  assert.deepEqual(await readAllInBatches(0, async (id) => id), []);
});
