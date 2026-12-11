import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { LATEST_PROTOCOL_VERSION, RPC_ERROR, ToolError, describeTool, handleMcpMessage, toJsonText, type McpTool, type ToolContext } from "./protocol.js";

const info = { name: "asset-oracle", title: "Asset Oracle", version: "1.0.0", instructions: "Start with get_platform_info." };
const context: ToolContext = { siteUrl: "https://testnet.assetoracleapp.xyz", rawTransactions: false, now: 0 };
const quiet = () => undefined;

const echo: McpTool = {
  name: "echo", title: "Echo", description: "Returns what it was given.", readOnly: true,
  input: z.object({ text: z.string().max(10), big: z.boolean().optional() }),
  async run(args) {
    if (args.text === "closed") throw new ToolError("Market 1 isn't taking stakes any more.");
    if (args.text === "boom") throw new Error("RPC down: secret detail");
    return { text: args.text, ...(args.big ? { units: 10n ** 18n } : {}) };
  },
};
const tools = [echo];
const call = (message: unknown) => handleMcpMessage(message, tools, info, context, quiet);

test("initialize agrees a protocol version and names the server", async () => {
  const known = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.deepEqual((known?.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
  const unknown = await call({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  const result = unknown?.result as { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: unknown }; instructions: string };
  assert.equal(result.protocolVersion, LATEST_PROTOCOL_VERSION);
  assert.equal(result.serverInfo.name, "asset-oracle");
  assert.ok(result.capabilities.tools);
  assert.equal(result.instructions, info.instructions);
});

test("notifications get no response, and ping answers", async () => {
  assert.equal(await call({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.deepEqual(await call({ jsonrpc: "2.0", id: "p", method: "ping" }), { jsonrpc: "2.0", id: "p", result: {} });
});

test("malformed requests and unknown methods are JSON-RPC errors", async () => {
  assert.equal((await call({ hello: 1 }))?.error?.code, RPC_ERROR.INVALID_REQUEST);
  assert.equal((await call({ jsonrpc: "2.0", id: {}, method: "ping" }))?.error?.code, RPC_ERROR.INVALID_REQUEST);
  assert.equal((await call({ jsonrpc: "2.0", id: 3, method: "resources/list" }))?.error?.code, RPC_ERROR.METHOD_NOT_FOUND);
  assert.equal((await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: {} } }))?.error?.code, RPC_ERROR.INVALID_PARAMS);
});

test("tools/list describes each tool with a JSON schema and read-only hints", async () => {
  const response = await call({ jsonrpc: "2.0", id: 5, method: "tools/list" });
  const [tool] = (response?.result as { tools: Array<ReturnType<typeof describeTool>> }).tools;
  assert.equal(tool.name, "echo");
  assert.equal((tool.inputSchema as { type: string }).type, "object");
  assert.equal("$schema" in tool.inputSchema, false);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
});

test("tools/call returns text and structured content, with big numbers as strings", async () => {
  const response = await call({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "echo", arguments: { text: "hi", big: true } } });
  const result = response?.result as { isError?: boolean; content: Array<{ type: string; text: string }>; structuredContent: Record<string, unknown> };
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent, { text: "hi", units: "1000000000000000000" });
  assert.deepEqual(JSON.parse(result.content[0].text), { text: "hi", units: "1000000000000000000" });
});

test("bad arguments and refusals come back as tool errors the agent can read", async () => {
  const bad = await call({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "echo", arguments: { text: "far too long text" } } });
  assert.equal((bad?.result as { isError: boolean }).isError, true);
  const closed = await call({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "echo", arguments: { text: "closed" } } });
  const closedResult = closed?.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(closedResult.isError, true);
  assert.match(closedResult.content[0].text, /isn't taking stakes/);
});

test("unexpected failures don't leak internal details", async () => {
  const response = await call({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "echo", arguments: { text: "boom" } } });
  const result = response?.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0].text, /secret/);
});

test("toJsonText turns bigints into strings", () => {
  assert.equal(toJsonText({ a: 5n }), JSON.stringify({ a: "5" }, null, 2));
});
