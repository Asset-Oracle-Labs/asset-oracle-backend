import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  buildFeeLines, chainTotals, exchangeFeeRecipient, formatUnitsPlain, managerFeeEntries, maskWallet,
  type FeeRow, type ManagerLog, type TokenInfo,
} from "./platformFeesLedger.js";

const TREASURY = "0x650fbe31000000000000000000000000000a3d77";
const POOL = "0x327c000000000000000000000000000000004cdd";
const CREATOR = "0xc0c0000000000000000000000000000000000001";
const VAL_A = "0xa11a000000000000000000000000000000000001";
const VAL_B = "0xb22b000000000000000000000000000000000002";
const TOKEN = "0x26e490d30e73c36800788dc6d6315946c4bbea24";
const MANAGER = "0xeeadc533d97cc4a04c94863cad52b2b098d74c37";

const credit = (account: string, amount: bigint, tx: string, logIndex: number): ManagerLog =>
  ({ name: "Credited", account, token: TOKEN, amount, txHash: tx, logIndex, blockNumber: 10n });

test("maskWallet shows only the start and end of a wallet", () => {
  assert.equal(maskWallet("0x650fBE3100000000000000000000000000003d77"), "0x650f…3d77");
  assert.equal(maskWallet(null), "not set");
  assert.equal(maskWallet("api-plans"), "api-plans");
});

test("formatUnitsPlain keeps exact whole and fraction parts", () => {
  assert.equal(formatUnitsPlain(1_234_500_000_000_000_000n, 18), "1.2345");
  assert.equal(formatUnitsPlain(10_000_000n, 6), "10");
  assert.equal(formatUnitsPlain(1n, 18), "0");
  assert.equal(formatUnitsPlain(-2_500_000n, 6), "-2.5");
});

test("trading fee on V6: creator gets 20%, treasury the rest, each to the wallet credited", () => {
  const logs: ManagerLog[] = [
    credit(CREATOR, 20n, "0xt1", 1),
    { name: "CreatorFeePaid", creator: CREATOR, amount: 20n, txHash: "0xt1", logIndex: 2, blockNumber: 10n },
    credit(TREASURY, 80n, "0xt1", 3),
    { name: "TradingFeesReleased", amount: 100n, txHash: "0xt1", logIndex: 4, blockNumber: 10n },
  ];
  const entries = managerFeeEntries(logs, { treasury: "0xfallback", token: TOKEN });
  assert.deepEqual(entries.map((e) => [e.kind, e.recipient, e.amount]), [
    ["trading-creator", CREATOR, "20"],
    ["trading-treasury", TREASURY, "80"],
  ]);
});

test("settlement fee: validators and pool are the validators part, the last credit is the treasury part", () => {
  const logs: ManagerLog[] = [
    credit(VAL_A, 7n, "0xs1", 1),
    credit(VAL_B, 7n, "0xs1", 2),
    credit(POOL, 1n, "0xs1", 3),
    credit(TREASURY, 85n, "0xs1", 4),
    { name: "FeesDistributed", validatorAmount: 15n, treasuryAmount: 85n, txHash: "0xs1", logIndex: 5, blockNumber: 10n },
    credit(TREASURY, 2n, "0xs1", 6),
    { name: "SettlementDustSwept", amount: 2n, txHash: "0xs1", logIndex: 7, blockNumber: 10n },
  ];
  const entries = managerFeeEntries(logs, { treasury: "0xfallback", token: TOKEN });
  assert.deepEqual(entries.map((e) => [e.kind, e.recipient, e.amount]), [
    ["settlement-validators", VAL_A, "7"],
    ["settlement-validators", VAL_B, "7"],
    ["settlement-validators", POOL, "1"],
    ["settlement-treasury", TREASURY, "85"],
    ["settlement-dust", TREASURY, "2"],
  ]);
});

test("a returned dispute bond is not a fee; a forfeited one is", () => {
  const logs: ManagerLog[] = [
    credit(VAL_A, 50n, "0xd1", 1),
    { name: "DisputeBondReturned", txHash: "0xd1", logIndex: 2, blockNumber: 10n },
    credit(TREASURY, 50n, "0xd2", 1),
    { name: "DisputeBondForfeited", amount: 50n, txHash: "0xd2", logIndex: 2, blockNumber: 11n },
  ];
  const entries = managerFeeEntries(logs, { treasury: "0xfallback", token: TOKEN });
  assert.deepEqual(entries.map((e) => [e.kind, e.recipient, e.amount]), [["dispute-bond", TREASURY, "50"]]);
});

test("a fee event with no credit before it keeps its amount with the fallback treasury", () => {
  const entries = managerFeeEntries(
    [{ name: "TradingFeesReleased", amount: 30n, txHash: "0xo", logIndex: 1, blockNumber: 3n }],
    { treasury: TREASURY, token: TOKEN },
  );
  assert.deepEqual(entries.map((e) => [e.kind, e.recipient, e.amount]), [["trading-treasury", TREASURY, "30"]]);
});

test("exchange fee goes to the last transfer of the fee amount before OrderFilled", () => {
  const transfers = [
    { token: TOKEN, from: "0xtaker", to: "0xmaker", value: 990n, logIndex: 3 },
    { token: TOKEN, from: "0xtaker", to: TREASURY, value: 10n, logIndex: 4 },
    { token: TOKEN, from: "0xother", to: "0xlater", value: 10n, logIndex: 9 },
  ];
  assert.equal(exchangeFeeRecipient(transfers, 5, 10n, TOKEN), TREASURY);
  assert.equal(exchangeFeeRecipient(transfers, 5, 11n, TOKEN), null);
});

test("buildFeeLines lists every fee with where it goes, and the chain total counts fees charged", () => {
  const now = Date.UTC(2026, 11, 12);
  const old = now - 40 * 86_400_000;
  const row = (kind: FeeRow["kind"], contract: string, recipient: string, amount: string, at = now): FeeRow =>
    ({ kind, contract, recipient, token: TOKEN, amount, at });
  const QR = "0x9999000000000000000000000000000000000001";
  const rows: FeeRow[] = [
    row("trading-treasury", MANAGER, TREASURY, "800000000000000000"),
    row("trading-creator", MANAGER, CREATOR, "200000000000000000"),
    row("settlement-treasury", MANAGER, TREASURY, "8500000000000000000", old),
    row("settlement-validators", MANAGER, POOL, "1500000000000000000", old),
    row("quick-rounds-charged", QR, QR, "3000000000000000000"),
    row("quick-rounds-sent", QR, TREASURY, "2000000000000000000"),
  ];
  const tokens = new Map<string, TokenInfo>([[TOKEN, { symbol: "USDT", decimals: 18 }]]);
  const lines = buildFeeLines({
    rows, tokens, now,
    contracts: [
      { kind: "markets", address: MANAGER, treasury: TREASURY, validatorPool: POOL, settlementFeeBps: 1000 },
      { kind: "quick-rounds", address: QR, name: "Bitcoin", treasury: TREASURY, feeBps: 1000, heldNow: "1000000000000000000", token: TOKEN },
    ],
  });
  const byName = new Map(lines.map((l) => [l.name, l]));
  const trading = byName.get("Trading fee (treasury part)")!;
  assert.deepEqual(trading.allTime, [{ symbol: "USDT", amount: "0.8" }]);
  assert.equal(trading.goesToNow, "0x650f…3d77");
  assert.deepEqual(trading.destinations.map((d) => [d.label, d.wallet]), [["Treasury", "0x650f…3d77"]]);
  const settlement = byName.get("Settlement fee (treasury part)")!;
  assert.deepEqual(settlement.allTime, [{ symbol: "USDT", amount: "8.5" }]);
  assert.deepEqual(settlement.last30Days, []);
  assert.equal(byName.get("Settlement fee (validators part)")!.destinations[0].label, "Validator pool");
  const quick = byName.get("Quick Rounds fee (Bitcoin)")!;
  assert.deepEqual(quick.allTime, [{ symbol: "USDT", amount: "3" }]);
  assert.deepEqual(quick.destinations.map((d) => [d.label, d.allTime[0]?.amount]), [["Treasury", "2"], ["Still in the contract", "1"]]);
  for (const line of lines) assert.ok(!/0x[0-9a-f]{40}/i.test(JSON.stringify(line)), `full wallet shown in ${line.name}`);
  const totals = chainTotals(lines);
  assert.deepEqual(totals.allTime, [{ symbol: "USDT", amount: "14" }]);
  assert.deepEqual(totals.last30Days, [{ symbol: "USDT", amount: "4" }]);
});

test("more than five wallets are added up into one row", () => {
  const now = Date.UTC(2026, 11, 12);
  const rows: FeeRow[] = Array.from({ length: 7 }, (_, i) => ({
    kind: "trading-creator", contract: MANAGER, recipient: `0x${(i + 1).toString(16).padStart(40, "0")}`, token: TOKEN, amount: String(100 - i), at: now,
  }));
  const lines = buildFeeLines({ rows, tokens: new Map([[TOKEN, { symbol: "USDT", decimals: 0 }]]), now, contracts: [{ kind: "markets", address: MANAGER, treasury: TREASURY }] });
  const creator = lines.find((l) => l.name === "Trading fee (market creator part)")!;
  assert.equal(creator.destinations.length, 6);
  assert.deepEqual(creator.destinations[5], { label: "Other wallets", wallet: "2 more wallets", allTime: [{ symbol: "USDT", amount: "189" }], last30Days: [{ symbol: "USDT", amount: "189" }] });
});
