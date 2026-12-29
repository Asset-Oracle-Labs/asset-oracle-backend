import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanSeenKeys, mergeSeenKeys, SEEN_KEYS_PER_CALL } from "./notificationReadRules.js";

test("only plain bell keys are kept, without repeats, up to the per-call limit", () => {
  assert.deepEqual(cleanSeenKeys(["paid:42421:0xabc:3", "watch-odds:7:50", "paid:42421:0xabc:3", 5, "<script>", "x".repeat(161)]), ["paid:42421:0xabc:3", "watch-odds:7:50"]);
  assert.deepEqual(cleanSeenKeys("paid:1"), []);
  assert.equal(cleanSeenKeys(Array.from({ length: 150 }, (_, i) => `points:${i}`)).length, SEEN_KEYS_PER_CALL);
});

test("new keys go last and the oldest drop off past the limit", () => {
  assert.deepEqual(mergeSeenKeys(["a", "b", "c"], ["b", "d"], 3), ["c", "b", "d"]);
  assert.deepEqual(mergeSeenKeys([], ["a"]), ["a"]);
});
