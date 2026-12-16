import { z } from "zod";

/**
 * A small, dependency-free Model Context Protocol server core (JSON-RPC 2.0 over Streamable HTTP, stateless).
 * It answers initialize, ping, tools/list and tools/call; everything else is "method not found".
 * Tool arguments are checked with zod, and the same schema is published to clients as JSON Schema.
 */

/** Newest first. A client asking for an older supported version gets that version back. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];

export const RPC_ERROR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
} as const;

/** A problem the agent can act on (bad market ID, market closed, ...). Shown to the model as the tool's result. */
export class ToolError extends Error {}

export type ToolContext = {
  /** Asset Oracle site that sign links open, without a trailing slash. */
  siteUrl: string;
  /** Whether prepare tools also return raw unsigned transactions (MCP_RAW_TRANSACTIONS). */
  rawTransactions: boolean;
  now: number;
  /** The API key the agent connected with, if any, and its address (for the tools that show credits). */
  caller?: { apiKey: string | null; ip: string };
};

/**
 * Whether a tools/call may run, decided after its arguments are checked. allow: false returns `result` as the tool's
 * result instead (payment required, or a bad key). refund is called when the tool then fails, so a failed call costs
 * nothing; meta is added to the result's _meta (what the call cost).
 */
export type ChargeDecision =
  | { allow: true; refund?: () => Promise<void>; meta?: Record<string, unknown> }
  | { allow: false; result: Record<string, unknown> };
export type ChargeHook = (tool: McpTool) => Promise<ChargeDecision>;

export type McpTool = {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  /** True for tools that only read. Clients ask the person before running a tool that is not read-only. */
  readOnly: boolean;
  run(args: Record<string, unknown>, context: ToolContext): Promise<Record<string, unknown>>;
};

export type ServerIcon = { src: string; mimeType: string; sizes: string[] };
export type ServerInfo = { name: string; title: string; version: string; instructions: string; icons?: ServerIcon[] };

type JsonRpcId = string | number | null;
export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** What tools/list shows for a tool: its JSON Schema and the hints clients use to decide when to ask the person. */
export function describeTool(tool: McpTool) {
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(tool.input) as Record<string, unknown>;
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema,
    annotations: {
      title: tool.title,
      readOnlyHint: tool.readOnly,
      destructiveHint: false,
      idempotentHint: true,
      // Read tools look at live markets and chains; prepare tools only build a link and change nothing.
      openWorldHint: false,
    },
  };
}

/** JSON text for a tool result. Big integers (token amounts) become strings so nothing is lost. */
export function toJsonText(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2);
}

function toolResult(value: Record<string, unknown>) {
  const structured = JSON.parse(toJsonText(value)) as Record<string, unknown>;
  return { content: [{ type: "text", text: toJsonText(value) }], structuredContent: structured };
}

function toolFailure(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

function issuesText(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "arguments"}: ${issue.message}`)
    .join("; ");
}

/**
 * Handles one JSON-RPC message. Returns the response, or null for a notification (which gets HTTP 202 and no body).
 * Never throws: an unexpected failure inside a tool becomes a tool error, so the agent can tell the person.
 */
export async function handleMcpMessage(
  message: unknown,
  tools: readonly McpTool[],
  info: ServerInfo,
  context: ToolContext,
  log: (text: string, error: unknown) => void = (text, error) => console.error(text, error instanceof Error ? error.message : error),
  charge?: ChargeHook,
): Promise<JsonRpcResponse | null> {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    const id = isRecord(message) && validId(message.id) ? message.id : null;
    return rpcError(id, RPC_ERROR.INVALID_REQUEST, "Expected a JSON-RPC 2.0 request.");
  }
  if (!("id" in message)) return null; // notifications/initialized, notifications/cancelled, ...
  if (!validId(message.id)) return rpcError(null, RPC_ERROR.INVALID_REQUEST, "The request id must be a string or a number.");
  const id = message.id;
  const params = isRecord(message.params) ? message.params : {};

  switch (message.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: info.name, title: info.title, version: info.version, ...(info.icons?.length ? { icons: info.icons } : {}) },
          instructions: info.instructions,
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: tools.map(describeTool) } };
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const tool = tools.find((item) => item.name === name);
      if (!tool) return rpcError(id, RPC_ERROR.INVALID_PARAMS, `Unknown tool: ${name || "(none)"}.`);
      const parsed = tool.input.safeParse(isRecord(params.arguments) ? params.arguments : {});
      if (!parsed.success) return { jsonrpc: "2.0", id, result: toolFailure(`Invalid arguments. ${issuesText(parsed.error)}`) };
      let decision: ChargeDecision = { allow: true };
      if (charge) {
        try {
          decision = await charge(tool);
        } catch (error) {
          log(`MCP charge for ${tool.name} failed:`, error);
          return { jsonrpc: "2.0", id, result: toolFailure("Asset Oracle could not answer just now. Try again in a minute.") };
        }
      }
      if (!decision.allow) return { jsonrpc: "2.0", id, result: decision.result };
      try {
        const result: Record<string, unknown> = toolResult(await tool.run(parsed.data as Record<string, unknown>, context));
        if (decision.meta) result._meta = decision.meta;
        return { jsonrpc: "2.0", id, result };
      } catch (error) {
        if (decision.refund) await decision.refund().catch((refundError) => log(`MCP refund for ${tool.name} failed:`, refundError));
        if (error instanceof ToolError) return { jsonrpc: "2.0", id, result: toolFailure(error.message) };
        log(`MCP tool ${tool.name} failed:`, error);
        return { jsonrpc: "2.0", id, result: toolFailure("Asset Oracle could not answer just now. Try again in a minute.") };
      }
    }
    default:
      return rpcError(id, RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${message.method}.`);
  }
}
