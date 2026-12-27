import { strict as assert } from "node:assert";
import test from "node:test";
import { pushWealthLinesToPeer, saveMessage, syncSecretMatches, WEALTH_SYNC_HEADER, WEALTH_SYNC_PATH, wealthSyncConfig } from "./wealthLinesSync.js";

const SECRET = "s".repeat(40);
const ON = { WEALTH_LINES_PEER_URL: "https://backend.example.com/", WEALTH_LINES_SYNC_SECRET: SECRET } as NodeJS.ProcessEnv;

test("Wealth line copy is off unless both settings are there and safe", () => {
  assert.equal(wealthSyncConfig({} as NodeJS.ProcessEnv), null);
  assert.equal(wealthSyncConfig({ WEALTH_LINES_PEER_URL: "https://a.example.com" } as NodeJS.ProcessEnv), null);
  assert.equal(wealthSyncConfig({ ...ON, WEALTH_LINES_SYNC_SECRET: "short" }), null);
  assert.equal(wealthSyncConfig({ ...ON, WEALTH_LINES_PEER_URL: "http://backend.example.com" }), null);
  assert.equal(wealthSyncConfig({ ...ON, WEALTH_LINES_PEER_URL: "https://backend.example.com?x=1" }), null);
  assert.deepEqual(wealthSyncConfig(ON), { peerUrl: "https://backend.example.com", secret: SECRET });
});

test("only the shared secret is accepted, and nothing while copying is off", () => {
  assert.equal(syncSecretMatches(SECRET, ON), true);
  assert.equal(syncSecretMatches(`${SECRET}x`, ON), false);
  assert.equal(syncSecretMatches(undefined, ON), false);
  assert.equal(syncSecretMatches(SECRET, {} as NodeJS.ProcessEnv), false);
});

test("a save sends the week's lines to the other backend with the secret", async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fetchImpl = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
  const lines = [{ personKey: "elon-musk", lineBillions: 400 }, { personKey: "jeff-bezos", lineBillions: null }];
  assert.deepEqual(await pushWealthLinesToPeer("2026-12-28", lines, "0xabc", { env: ON, fetchImpl }), { status: "copied" });
  assert.ok(seen);
  const sent = seen as { url: string; init: RequestInit };
  assert.equal(sent.url, `https://backend.example.com${WEALTH_SYNC_PATH}`);
  assert.equal((sent.init.headers as Record<string, string>)[WEALTH_SYNC_HEADER], SECRET);
  const body = JSON.parse(String(sent.init.body));
  assert.equal(body.week, "2026-12-28");
  assert.deepEqual(body.lines, lines);
});

test("copy problems are reported, never thrown, and nothing is sent while off", async () => {
  let calls = 0;
  const refuse = (async () => { calls += 1; return new Response(JSON.stringify({ error: "The copy secret doesn't match." }), { status: 401 }); }) as unknown as typeof fetch;
  assert.deepEqual(await pushWealthLinesToPeer("2026-12-28", [], "0xabc", { env: ON, fetchImpl: refuse }), { status: "failed", reason: "The copy secret doesn't match." });
  const down = (async () => { calls += 1; throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  assert.deepEqual(await pushWealthLinesToPeer("2026-12-28", [], "0xabc", { env: ON, fetchImpl: down }), { status: "failed", reason: "it couldn't be reached" });
  const before = calls;
  assert.deepEqual(await pushWealthLinesToPeer("2026-12-28", [], "0xabc", { env: {} as NodeJS.ProcessEnv, fetchImpl: down }), { status: "off" });
  assert.equal(calls, before);
});

test("the Save message says where the lines went", () => {
  assert.equal(saveMessage({ status: "off" }, "testnet", "mainnet"), "Saved. The markets open on Monday morning from these lines.");
  assert.equal(saveMessage({ status: "copied" }, "testnet", "mainnet"), "Saved on testnet and mainnet. The markets open on Monday morning from these lines.");
  assert.match(saveMessage({ status: "failed", reason: "it couldn't be reached" }, "testnet", "mainnet"), /^Saved on testnet, but the copy to mainnet didn't go through \(it couldn't be reached\)\. Set them on the mainnet Support Admin page\.$/);
});
