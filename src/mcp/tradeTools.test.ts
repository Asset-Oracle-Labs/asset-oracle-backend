import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED = "true";
process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS = "0x1111111111111111111111111111111111111111";
const { TRADE_TOOLS, cashOutQuote, costOf, parlayProblem, positionUnits, priceUnits } = await import("./tradeTools.js");
const { mcpTools } = await import("./tools.js");
const { ToolError } = await import("./protocol.js");

const E18 = 10n ** 18n;
const WALLET = "0x2222222222222222222222222222222222222222";

test("the trading tools are listed, prepare only, and none is an admin action", () => {
  const names = mcpTools("mainnet").map((tool) => tool.name);
  for (const tool of TRADE_TOOLS) {
    assert.ok(names.includes(tool.name), tool.name);
    assert.equal(tool.readOnly, false, tool.name);
    assert.match(tool.name, /^prepare_/);
  }
});

test("amounts and prices take only what the site's fields take", () => {
  assert.equal(positionUnits("2.5", 18, "USDT"), 25n * 10n ** 17n);
  assert.equal(positionUnits("2.5", 6, "USDT"), 2_500_000n);
  for (const bad of ["0", "-1", "1e3", "1.1234567", "abc", ""]) assert.throws(() => positionUnits(bad, 18, "USDT"), ToolError, bad);
  assert.equal(priceUnits("0.62", 18), 62n * 10n ** 16n);
  assert.equal(priceUnits(".5", 6), 500_000n);
  for (const bad of ["1", "1.0", "0", "0.0", "1.5", "0.1234567", "-0.2"]) assert.throws(() => priceUnits(bad, 18), ToolError, bad);
});

test("costs round up and a cash-out pays the buyer's money less the seller's fee, as the exchange does", () => {
  assert.equal(costOf(3n, 1n, 2n), 2n);
  assert.equal(costOf(10n * E18, 62n * 10n ** 16n, E18), 62n * 10n ** 17n);
  const order = { id: 1n, maker: WALLET, marketId: 7n, yesSide: true, isSell: false, amount: 10n * E18, price: 6n * 10n ** 17n, deposit: 6n * E18 };
  const part = cashOutQuote(order, 4n * E18, E18, 100n);
  assert.equal(part.take, 4n * E18);
  assert.equal(part.paid, 24n * 10n ** 17n);
  assert.equal(part.fee, 24n * 10n ** 15n);
  assert.equal(part.net, part.paid - part.fee);
  const all = cashOutQuote(order, 50n * E18, E18, 100n);
  assert.equal(all.take, order.amount);
  assert.equal(all.paid, order.deposit);
});

test("a parlay needs 2 to 5 distinct open picks that close one after another", () => {
  const now = 1_000;
  assert.equal(parlayProblem([{ marketId: "1", closesAt: 2_000 }, { marketId: "2", closesAt: 3_000 }], now), null);
  assert.match(parlayProblem([{ marketId: "1", closesAt: 2_000 }], now) ?? "", /2 to 5/);
  assert.match(parlayProblem([{ marketId: "1", closesAt: 2_000 }, { marketId: "1", closesAt: 3_000 }], now) ?? "", /once/);
  assert.match(parlayProblem([{ marketId: "1", closesAt: 500 }, { marketId: "2", closesAt: 3_000 }], now) ?? "", /closed/);
  assert.match(parlayProblem([{ marketId: "1", closesAt: 3_000 }, { marketId: "2", closesAt: 3_000 }], now) ?? "", /same time/);
});

test("on testnet, where there is no exchange or parlay contract, the trading tools say they are mainnet only", async () => {
  if (!mcpTools().some((tool) => tool.name === "prepare_test_funds")) return;
  const context = { siteUrl: "https://testnet.assetoracleapp.xyz", rawTransactions: false, now: Date.now() };
  const calls: Record<string, Record<string, unknown>> = {
    prepare_cash_out: { marketId: "1", side: "YES", wallet: WALLET },
    prepare_buy_position: { marketId: "1", side: "NO" },
    prepare_position_order: { marketId: "1", side: "YES", action: "buy", amount: "5", price: "0.5" },
    prepare_cancel_order: { orderId: "1", wallet: WALLET },
    prepare_parlay: { picks: [{ marketId: "1", side: "YES" }, { marketId: "2", side: "NO" }], amount: "5" },
    prepare_parlay_withdraw: { parlayId: "1", wallet: WALLET },
  };
  for (const tool of TRADE_TOOLS) {
    await assert.rejects(tool.run(calls[tool.name], context), (error: unknown) => error instanceof ToolError && /mainnet/.test(error.message), tool.name);
  }
});
