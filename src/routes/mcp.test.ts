import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, test } from "node:test";
import express from "express";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
// The market contract set by the older single-chain settings, as on testnet today.
process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED = "true";
process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS = "0x1111111111111111111111111111111111111111";
const { MCP_SERVER_INFO, createMcpRouter, mcpEnabled, mcpIcons, mcpLimits, mcpRawTransactions, mcpSiteUrl } = await import("./mcp.js");
const { mcpTools } = await import("../mcp/tools.js");

function serve(env: NodeJS.ProcessEnv) {
  const app = express();
  app.use(express.json());
  app.use("/mcp", createMcpRouter(env));
  return createServer(app);
}

const on = serve({ MCP_ENABLED: "true" });
const off = serve({ MCP_ENABLED: "false" });
let onUrl = "";
let offUrl = "";

before(async () => {
  for (const server of [on, off]) server.listen(0, "127.0.0.1");
  await Promise.all([once(on, "listening"), once(off, "listening")]);
  const port = (server: typeof on) => { const address = server.address(); if (!address || typeof address === "string") throw new Error("no port"); return address.port; };
  onUrl = `http://127.0.0.1:${port(on)}/mcp`;
  offUrl = `http://127.0.0.1:${port(off)}/mcp`;
});
after(() => { on.close(); off.close(); });

const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, {
  method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body),
});

test("MCP is on by default on testnet only, and can be switched", () => {
  assert.equal(mcpEnabled({}, "testnet"), true);
  assert.equal(mcpEnabled({}, "mainnet"), false);
  assert.equal(mcpEnabled({ MCP_ENABLED: "true" }, "mainnet"), true);
  assert.equal(mcpEnabled({ MCP_ENABLED: "false" }, "testnet"), false);
});

test("unsigned transactions are on by default on testnet only, and can be switched", () => {
  assert.equal(mcpRawTransactions({}, "testnet"), true);
  assert.equal(mcpRawTransactions({}, "mainnet"), false);
  assert.equal(mcpRawTransactions({ MCP_RAW_TRANSACTIONS: "true" }, "mainnet"), true);
  assert.equal(mcpRawTransactions({ MCP_RAW_TRANSACTIONS: " TRUE " }, "mainnet"), true);
  assert.equal(mcpRawTransactions({ MCP_RAW_TRANSACTIONS: "false" }, "testnet"), false);
  assert.equal(mcpRawTransactions({ MCP_RAW_TRANSACTIONS: "yes" }, "mainnet"), false);
});

test("the instructions tell agents the server never sends and who signs unsigned transactions", () => {
  assert.match(MCP_SERVER_INFO.instructions, /unsigned/);
  assert.match(MCP_SERVER_INFO.instructions, /never sends them/);
  assert.match(MCP_SERVER_INFO.instructions, /if you hold no such wallet, give the person the signLink/);
  assert.match(MCP_SERVER_INFO.instructions, /Never ask the person for a private key/);
});

test("links open the configured https site, never anything else", () => {
  assert.equal(mcpSiteUrl({ MCP_SITE_URL: "https://preview.assetoracleapp.xyz/" }), "https://preview.assetoracleapp.xyz");
  assert.notEqual(mcpSiteUrl({ MCP_SITE_URL: "javascript:alert(1)" }), "javascript:alert(1)");
  assert.match(mcpSiteUrl({ MCP_SITE_URL: "http://plain.example" }), /^https:\/\//);
});

test("initialize answers with a session id, and the tools are listed", async () => {
  const init = await post(onUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  assert.equal(init.status, 200);
  const session = init.headers.get("mcp-session-id");
  assert.match(session ?? "", /^[0-9a-f-]{36}$/);
  const body = await init.json() as { result: { protocolVersion: string } };
  assert.equal(body.result.protocolVersion, "2025-06-18");

  const initialized = await post(onUrl, { jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": session ?? "" });
  assert.equal(initialized.status, 202);

  const list = await post(onUrl, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": session ?? "" });
  const tools = (await list.json() as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } }).result.tools;
  const names = tools.map((tool) => tool.name);
  for (const name of ["get_platform_info", "list_markets", "get_market", "get_wallet_positions", "get_quick_rounds", "prepare_stake", "prepare_claim", "prepare_quick_round_bet"]) {
    assert.ok(names.includes(name), name);
  }
  // Nothing that only the owner, admins or validators may do is offered to agents.
  assert.equal(names.some((name) => /admin|owner|resolve|validator|publish|approve|propose/.test(name)), false);
  assert.ok(tools.filter((tool) => tool.name.startsWith("prepare_")).every((tool) => tool.annotations.readOnlyHint === false));
  assert.ok(tools.filter((tool) => tool.name.startsWith("get_") || tool.name.startsWith("list_")).every((tool) => tool.annotations.readOnlyHint === true));
});

test("prepare tools refuse bad input before reading anything", async () => {
  const response = await post(onUrl, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "prepare_stake", arguments: { marketId: "0", side: "MAYBE", amount: "10" } } });
  const result = (await response.json() as { result: { isError: boolean } }).result;
  assert.equal(result.isError, true);
});

test("batches, GET and DELETE are refused; a switched-off server is not found", async () => {
  assert.equal((await post(onUrl, [{ jsonrpc: "2.0", id: 1, method: "ping" }])).status, 400);
  assert.equal((await fetch(onUrl)).status, 405);
  assert.equal((await fetch(onUrl, { method: "DELETE" })).status, 405);
  assert.equal((await post(offUrl, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 404);
});

test("test funds are offered on testnet only", () => {
  assert.ok(mcpTools("testnet").some((tool) => tool.name === "prepare_test_funds"));
  assert.equal(mcpTools("mainnet").some((tool) => tool.name === "prepare_test_funds"), false);
  assert.equal(mcpTools("mainnet").length, mcpTools("testnet").length - 1);
});

test("platform info names the market contract even when the chain list leaves it out", async () => {
  const response = await post(onUrl, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_platform_info", arguments: {} } });
  const info = (await response.json() as { result: { structuredContent: { chains: Array<{ chainId: number; contracts: Record<string, string>; deploymentBlocks?: unknown }>; actionsChainId: number } } }).result.structuredContent;
  const chain = info.chains.find((item) => item.chainId === info.actionsChainId);
  assert.equal(chain?.contracts.marketManager, "0x1111111111111111111111111111111111111111");
  assert.equal(chain && "deploymentBlocks" in chain, false);
});

test("the connector names its logo, and the logo is served for other sites to show", async () => {
  const init = await post(onUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  const info = (await init.json() as { result: { serverInfo: { icons: Array<{ src: string; mimeType: string }> } } }).result.serverInfo;
  assert.equal(info.icons[0]?.mimeType, "image/png");
  const icon = await fetch(info.icons[0]?.src ?? "");
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/png");
  assert.equal(icon.headers.get("cross-origin-resource-policy"), "cross-origin");
  const bytes = Buffer.from(await icon.arrayBuffer());
  assert.deepEqual([...bytes.subarray(1, 4)], [0x50, 0x4e, 0x47]); // "PNG"
  assert.equal((await fetch(`${onUrl}/icon-48.png`)).status, 200);
  assert.equal((await fetch(`${offUrl}/icon.png`)).status, 404);
});

test("logo links use https on a real address and refuse odd host headers", () => {
  assert.equal(mcpIcons("api.assetoracleapp.xyz")[0]?.src, "https://api.assetoracleapp.xyz/mcp/icon.png");
  assert.deepEqual(mcpIcons("evil.example/x?"), []);
  assert.deepEqual(mcpIcons(undefined), []);
});

test("full audit N8: limits default to 300 per address and 10,000 overall, and can be changed", () => {
  assert.deepEqual(mcpLimits({}), { perSession: 120, perAddress: 300, overall: 10_000 });
  assert.deepEqual(mcpLimits({ MCP_PER_IP_PER_MINUTE: "150", MCP_GLOBAL_PER_MINUTE: "20000" }), { perSession: 120, perAddress: 150, overall: 20_000 });
  assert.equal(mcpLimits({ MCP_GLOBAL_PER_MINUTE: "off" }).overall, Number.MAX_SAFE_INTEGER);
  assert.equal(mcpLimits({ MCP_PER_IP_PER_MINUTE: "0", MCP_GLOBAL_PER_MINUTE: "nonsense" }).perAddress, 300);
});

test("full audit N8: requests one address's limit turns away don't use up the overall limit", async () => {
  const server = serve({ MCP_ENABLED: "true", MCP_PER_IP_PER_MINUTE: "3", MCP_GLOBAL_PER_MINUTE: "5" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const errors: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const response = await post(url, { jsonrpc: "2.0", id: i, method: "tools/list" });
      if (response.status === 429) errors.push((await response.json() as { error: string }).error);
      else await response.arrayBuffer();
    }
    assert.equal(errors.length, 7);
    // Every refusal is this address's own limit; the shared room (5) was never reached by its 3 allowed requests.
    assert.ok(errors.every((error) => /from this address/.test(error)), errors.join(" | "));
  } finally {
    server.close();
  }
});
