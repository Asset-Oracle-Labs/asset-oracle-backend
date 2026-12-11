import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { MORE_READ_TOOLS, bookFor, rangeKeyOf } = await import("./readTools.js");
const { mcpTools } = await import("./tools.js");
const { ToolError } = await import("./protocol.js");

const MAKER = "0x2222222222222222222222222222222222222222";
const order = (id: bigint, isSell: boolean, price: bigint, extra: Partial<{ marketId: bigint; yesSide: boolean; amount: bigint; maker: string }> = {}) => ({
  id, maker: extra.maker ?? MAKER, marketId: extra.marketId ?? 7n, yesSide: extra.yesSide ?? true, isSell, amount: extra.amount ?? 10n, price, deposit: 0n,
});

test("the new read tools are offered on both networks, and all of them only read", () => {
  for (const network of ["testnet", "mainnet"]) {
    const names = mcpTools(network).map((tool) => tool.name);
    for (const tool of MORE_READ_TOOLS) assert.ok(names.includes(tool.name), `${tool.name} on ${network}`);
  }
  assert.equal(MORE_READ_TOOLS.every((tool) => tool.readOnly), true);
  assert.equal(new Set(mcpTools("mainnet").map((tool) => tool.name)).size, mcpTools("mainnet").length, "tool names are unique");
});

test("the order book lists one market and side: sells cheapest first, buys highest first, oldest first on ties", () => {
  const orders = [
    order(1n, true, 700n), order(2n, true, 600n), order(3n, true, 600n),
    order(4n, false, 400n), order(5n, false, 500n),
    order(6n, true, 100n, { marketId: 8n }), order(7n, true, 100n, { yesSide: false }),
    order(8n, true, 100n, { amount: 0n }), order(9n, false, 900n, { maker: "0x0000000000000000000000000000000000000000" }),
  ];
  const { sells, buys } = bookFor(orders, 7n, true);
  assert.deepEqual(sells.map((item) => item.id), [2n, 3n, 1n]);
  assert.deepEqual(buys.map((item) => item.id), [5n, 4n]);
});

test("range markets group by their set and close minute, and other markets are not range markets", () => {
  const closes = "2026-12-14T16:00:00.000Z";
  const level = (closesAt: string | Date, groupKey?: string) => ({ closesAt, resolutionRule: groupKey ? { query: { groupKey } } : {} });
  assert.equal(rangeKeyOf(level(closes, "range:BTC:2026-12-14")), rangeKeyOf(level(new Date("2026-12-14T16:00:20.000Z"), "range:BTC:2026-12-14")));
  assert.notEqual(rangeKeyOf(level(closes, "range:BTC:2026-12-14")), rangeKeyOf(level("2026-12-21T16:00:00.000Z", "range:BTC:2026-12-14")));
  assert.equal(rangeKeyOf(level(closes, "election:2027")), null);
  assert.equal(rangeKeyOf(level(closes)), null);
});

test("the order book and parlays explain themselves where the exchange isn't deployed", async () => {
  if (mcpTools().some((tool) => tool.name === "prepare_test_funds")) {
    const context = { siteUrl: "https://testnet.assetoracleapp.xyz", rawTransactions: false, now: Date.now() };
    const book = MORE_READ_TOOLS.find((tool) => tool.name === "get_order_book")!;
    const parlays = MORE_READ_TOOLS.find((tool) => tool.name === "get_parlays")!;
    await assert.rejects(book.run({ marketId: "1" }, context), (error: unknown) => error instanceof ToolError && /mainnet/.test(error.message));
    await assert.rejects(parlays.run({ wallet: MAKER }, context), (error: unknown) => error instanceof ToolError && /mainnet/.test(error.message));
  }
});
