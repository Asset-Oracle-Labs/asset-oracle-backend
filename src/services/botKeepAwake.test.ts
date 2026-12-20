import { strict as assert } from "node:assert";
import test from "node:test";
import { KEEP_AWAKE_EVERY_MS, keepAwakeUrl, pingBot } from "./botKeepAwake.js";

test("the ping is off unless BOT_KEEPALIVE_URL is a plain https address", () => {
  assert.equal(keepAwakeUrl({}), null);
  assert.equal(keepAwakeUrl({ BOT_KEEPALIVE_URL: "  " }), null);
  assert.equal(keepAwakeUrl({ BOT_KEEPALIVE_URL: "http://bot.onrender.com" }), null);
  assert.equal(keepAwakeUrl({ BOT_KEEPALIVE_URL: "not a url" }), null);
  assert.equal(keepAwakeUrl({ BOT_KEEPALIVE_URL: "https://user:pass@bot.onrender.com" }), null);
  assert.equal(keepAwakeUrl({ BOT_KEEPALIVE_URL: " https://bot.onrender.com " }), "https://bot.onrender.com/");
});

test("it pings well inside Render's 15-minute sleep window", () => {
  assert.ok(KEEP_AWAKE_EVERY_MS < 15 * 60_000);
});

test("a ping sends a plain GET and never throws", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const ok = async (url: string, init: { method: string }) => { calls.push({ url, method: init.method }); return { status: 200 }; };
  assert.equal(await pingBot("https://bot.onrender.com/", ok), 200);
  assert.deepEqual(calls, [{ url: "https://bot.onrender.com/", method: "GET" }]);

  const failing = async () => { throw new Error("network down"); };
  assert.equal(await pingBot("https://bot.onrender.com/", failing), null);
  assert.equal(await pingBot("https://bot.onrender.com/", async () => ({ status: 503 })), 503);
});
