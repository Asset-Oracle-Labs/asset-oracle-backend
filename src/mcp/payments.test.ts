import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { TOOL_TIERS, apiKeyFrom, createToolCharger, freePaidCallsPerDay, mcpPaymentsEnabled, toolPriceMicro } = await import("./payments.js");
const { handleMcpMessage } = await import("./protocol.js");
const { mcpTools } = await import("./tools.js");
const { API_PLANS } = await import("../services/apiPlans.js");
type ChargerDeps = import("./payments.js").ChargerDeps;
type McpTool = import("./protocol.js").McpTool;

const KEY = "ao_" + "k".repeat(32);
const WALLET = "0x" + "a".repeat(40);
const SITE = "https://testnet.assetoracleapp.xyz";

const readTool = (name: string): McpTool => ({ name, title: name, description: name, readOnly: true, input: z.object({}), async run() { return { ok: true }; } });

function deps(overrides: Partial<ChargerDeps> = {}) {
  const calls: string[] = [];
  const base: ChargerDeps = {
    enabled: true,
    freePerDay: 100,
    siteUrl: SITE,
    owner: async () => null,
    usePlan: async () => ({ ok: false, reason: "invalid" }),
    useFree: async () => { calls.push("free"); return null; },
    returnFree: async () => { calls.push("returnFree"); },
    spend: async () => { calls.push("spend"); return null; },
    refund: async () => { calls.push("refund"); },
    log: async (_subject, _tool, via) => { calls.push(`log:${via}`); },
    payment: () => ({ treasury: "0x" + "b".repeat(40), decimals: 18 }),
  };
  return { deps: { ...base, ...overrides }, calls };
}

test("every read-only tool has a price tier, and every priced name is a real tool", () => {
  const tools = mcpTools("testnet");
  const names = new Set(tools.map((tool) => tool.name));
  for (const tool of tools.filter((item) => item.readOnly)) assert.ok(tool.name in TOOL_TIERS, `${tool.name} has no price tier`);
  for (const name of Object.keys(TOOL_TIERS)) assert.ok(names.has(name), `${name} is priced but is not a tool`);
  // Every prepare_ tool is free.
  for (const tool of tools.filter((item) => !item.readOnly)) assert.equal(toolPriceMicro(tool), 0n, tool.name);
  assert.equal(toolPriceMicro(readTool("get_track_record")), 10_000n);
  assert.equal(toolPriceMicro(readTool("get_quick_rounds")), 1_000n);
});

test("payments default on for testnet and off for mainnet; the free allowance defaults to 100", () => {
  assert.equal(mcpPaymentsEnabled({}, "testnet"), true);
  assert.equal(mcpPaymentsEnabled({}, "mainnet"), false);
  assert.equal(mcpPaymentsEnabled({ MCP_PAYMENTS_ENABLED: "true" }, "mainnet"), true);
  assert.equal(freePaidCallsPerDay({}), 100);
  assert.equal(freePaidCallsPerDay({ MCP_FREE_PAID_CALLS_PER_DAY: "0" }), 0);
  assert.equal(freePaidCallsPerDay({ MCP_FREE_PAID_CALLS_PER_DAY: "lots" }), 100);
});

test("the API key is read from X-API-Key, a Bearer header or ?key=", () => {
  const req = (headers: Record<string, string>, query: Record<string, unknown> = {}) => ({ header: (name: string) => headers[name.toLowerCase()], query });
  assert.equal(apiKeyFrom(req({ "x-api-key": KEY })), KEY);
  assert.equal(apiKeyFrom(req({ authorization: `Bearer ${KEY}` })), KEY);
  assert.equal(apiKeyFrom(req({ authorization: "Bearer some-oauth-token" })), null);
  assert.equal(apiKeyFrom(req({}, { key: KEY })), KEY);
  assert.equal(apiKeyFrom(req({})), null);
});

test("free tools and switched-off payments never touch the database", async () => {
  const { deps: on, calls } = deps();
  assert.deepEqual(await createToolCharger({ apiKey: null, ip: "1.2.3.4" }, on)(readTool("list_markets")), { allow: true });
  const { deps: off, calls: offCalls } = deps({ enabled: false });
  assert.deepEqual(await createToolCharger({ apiKey: KEY, ip: "1.2.3.4" }, off)(readTool("get_track_record")), { allow: true });
  assert.deepEqual([...calls, ...offCalls], []);
});

test("without a key, a paid tool uses the address's free calls, then asks for payment in the x402 shape", async () => {
  let used = 99;
  const subjects: string[] = [];
  const { deps: d, calls } = deps({ useFree: async (subject, perDay) => { subjects.push(subject); return used < perDay ? ++used : null; } });
  const charge = createToolCharger({ apiKey: null, ip: "1.2.3.4" }, d);
  const first = await charge(readTool("get_order_book"));
  assert.equal(first.allow, true);
  assert.equal(subjects[0], "ip:1.2.3.4");
  assert.deepEqual(first.allow && Object.values(first.meta ?? {})[0], { via: "free_allowance", price: "0.005", freeCallsLeftToday: 0 });
  await (first.allow && first.refund?.());
  assert.ok(calls.includes("returnFree"));
  const second = await charge(readTool("get_order_book"));
  assert.equal(second.allow, false);
  // No key: credits are never spent for an address.
  assert.ok(!calls.includes("spend"));
  const result = !second.allow ? second.result as { isError: boolean; structuredContent: Record<string, any> } : null;
  assert.equal(result?.isError, true);
  assert.equal(result?.structuredContent.x402Version, 1);
  assert.equal(result?.structuredContent.error, "payment_required");
  assert.equal(result?.structuredContent.accepts[0].scheme, "prepaid-credits");
  assert.equal(result?.structuredContent.accepts[0].maxAmountRequired, (10n ** 18n).toString());
});

test("a free-plan key spends its wallet's credits once the free calls are gone", async () => {
  const spent: Array<[string, bigint]> = [];
  const { deps: d } = deps({
    owner: async () => ({ keyId: "1", wallet: WALLET, plan: API_PLANS.free }),
    spend: async (wallet, micro) => { spent.push([wallet, micro]); return 990_000n; },
  });
  const decision = await createToolCharger({ apiKey: KEY, ip: "1.2.3.4" }, d)(readTool("get_track_record"));
  assert.equal(decision.allow, true);
  assert.deepEqual(spent, [[WALLET, 10_000n]]);
  const meta = decision.allow ? (Object.values(decision.meta ?? {})[0] as Record<string, unknown>) : {};
  assert.equal(meta.via, "credits");
  assert.equal(meta.price, "0.01");
  assert.equal(meta.creditsLeft, "0.99");
});

test("a paid plan's key covers paid tools, and falls back to free calls and credits over its daily limit", async () => {
  let planCalls = 0;
  const { deps: d, calls } = deps({
    owner: async () => ({ keyId: "1", wallet: WALLET, plan: API_PLANS.starter }),
    usePlan: async () => (++planCalls === 1 ? { ok: true, keyId: "1", used: 5, limit: 10_000, plan: API_PLANS.starter } : { ok: false, reason: "limit", plan: API_PLANS.starter }),
    useFree: async () => 1,
  });
  const charge = createToolCharger({ apiKey: KEY, ip: "1.2.3.4" }, d);
  const covered = await charge(readTool("get_leaderboard"));
  assert.equal(covered.allow && (Object.values(covered.meta ?? {})[0] as any).via, "plan");
  const over = await charge(readTool("get_leaderboard"));
  assert.equal(over.allow && (Object.values(over.meta ?? {})[0] as any).via, "free_allowance");
  assert.deepEqual(calls, ["log:plan", "log:free"]);
});

test("a key that isn't valid is refused on paid tools", async () => {
  const { deps: d, calls } = deps();
  const decision = await createToolCharger({ apiKey: KEY, ip: "1.2.3.4" }, d)(readTool("get_parlays"));
  assert.equal(decision.allow, false);
  assert.match(!decision.allow ? String((decision.result as any).content[0].text) : "", /isn't valid/);
  assert.deepEqual(calls, []);
});

test("the protocol charges after the arguments check, refunds a failed call, and adds what it cost", async () => {
  const info = { name: "t", title: "t", version: "1", instructions: "" };
  const context = { siteUrl: SITE, rawTransactions: false, now: 0 };
  const failing: McpTool = { ...readTool("get_order_book"), input: z.object({ id: z.string() }), async run(args) { if (args.id === "bad") throw new Error("down"); return { id: args.id }; } };
  const events: string[] = [];
  const charge = async () => { events.push("charge"); return { allow: true as const, refund: async () => { events.push("refund"); }, meta: { cost: "0.005" } }; };
  const call = (args: unknown) => handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_order_book", arguments: args } }, [failing], info, context, () => undefined, charge);
  await call({});
  assert.deepEqual(events, []); // invalid arguments: not charged
  const ok = await call({ id: "7" }) as { result: { _meta?: unknown } };
  assert.deepEqual(ok.result._meta, { cost: "0.005" });
  await call({ id: "bad" });
  assert.deepEqual(events, ["charge", "charge", "refund"]);
  const refused = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_order_book", arguments: { id: "1" } } }, [failing], info, context, () => undefined,
    async () => ({ allow: false as const, result: { content: [{ type: "text", text: "pay" }], isError: true } }));
  assert.deepEqual((refused as { result: unknown }).result, { content: [{ type: "text", text: "pay" }], isError: true });
});
