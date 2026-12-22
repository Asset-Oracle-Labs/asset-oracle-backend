import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
const { makerFillPoints, makerExchanges, MAKER_BASE_POINTS, MAKER_BONUS_CAP } = await import("./makerPoints.js");
const { CAPPED_TYPES, BOOSTED_TYPES } = await import("./pointsEngine.js");

const MAKER = "0x1111111111111111111111111111111111111111";
const TAKER = "0x2222222222222222222222222222222222222222";
const USDT = 10n ** 18n;

test("a filled maker order earns 10 plus 1 per whole USDT paid, up to 20 more", () => {
  assert.equal(makerFillPoints(MAKER, TAKER, 5n * USDT, 18), MAKER_BASE_POINTS + 5);
  assert.equal(makerFillPoints(MAKER, TAKER, 500n * USDT, 18), MAKER_BASE_POINTS + MAKER_BONUS_CAP);
  assert.equal(makerFillPoints(MAKER, TAKER, 1_500000n, 6), 11);
});

test("self-fills and fills under 1 USDT earn nothing", () => {
  assert.equal(makerFillPoints(MAKER, MAKER.toUpperCase().replace("0X", "0x"), 50n * USDT, 18), 0);
  assert.equal(makerFillPoints(MAKER, TAKER, USDT - 1n, 18), 0);
});

test("maker points count toward the 500 a day and are not boosted", () => {
  assert.ok((CAPPED_TYPES as readonly string[]).includes("MAKER_FILL"));
  assert.ok(!(BOOSTED_TYPES as readonly string[]).includes("MAKER_FILL"));
});

test("only enabled chains with an exchange and known decimals are read", () => {
  const chain = (chainId: number, extra: Record<string, unknown>) => ({
    key: `c${chainId}`, chainId, name: "x", environment: "mainnet", rpcUrls: ["https://rpc"], explorerUrl: "https://scan",
    nativeCurrency: { name: "x", symbol: "x", decimals: 18 }, confirmations: 3, enabled: true, default: false,
    contracts: {}, tokens: { USDT: { symbol: "USDT", address: "0x26E490d30e73c36800788DC6d6315946C4BbEa24", decimals: 18 } }, deploymentBlocks: {}, ...extra,
  });
  const list = makerExchanges([
    chain(1, { contracts: { positionExchange: "0xC02A2621Dae6E6599d69b0773f21890c828f8F37" } }),
    chain(2, { contracts: {} }),
    chain(3, { enabled: false, contracts: { positionExchange: "0xC02A2621Dae6E6599d69b0773f21890c828f8F37" } }),
  ] as never);
  assert.deepEqual(list.map((item) => item.chainId), [1]);
  assert.equal(list[0].address, "0xc02a2621dae6e6599d69b0773f21890c828f8f37");
});
