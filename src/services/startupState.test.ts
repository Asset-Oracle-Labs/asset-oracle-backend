import { strict as assert } from "node:assert";
import test from "node:test";
import { publicProblem, startupAttempted, startupFailed, startupState, startupSucceeded } from "./startupState.js";

test("the health page never shows a database URL or a key", () => {
  assert.equal(publicProblem(new Error("connect to postgresql://u:secret@dpg-1-a/db failed")), "connect to [database URL] failed");
  assert.equal(publicProblem(new Error(`bad key 0x${"a".repeat(64)}`)), "bad key [hidden]");
  assert.equal(publicProblem(new Error("fetch https://rpc.example.com/v2/abc123 failed")), "fetch [url] failed");
});

test("start-up records failures and recovers", () => {
  startupAttempted();
  startupFailed(new Error("getaddrinfo ENOTFOUND dpg-1-a"));
  assert.equal(startupState().ready, false);
  assert.equal(startupState().problem, "getaddrinfo ENOTFOUND dpg-1-a");
  startupAttempted();
  startupSucceeded();
  assert.deepEqual([startupState().ready, startupState().problem, startupState().attempts], [true, null, 2]);
});
