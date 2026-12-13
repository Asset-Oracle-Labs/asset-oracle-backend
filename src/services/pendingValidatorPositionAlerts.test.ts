import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  pendingValidatorPositionKey,
  pendingValidatorPositionText,
  sendPendingValidatorPositionAlerts,
  type PendingValidatorPosition,
} from "./pendingValidatorPositionAlerts.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const MANAGER = "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD";
const change = { seat: 2, current: A, replacement: B, effectiveAtMs: 1_765_000_000_000 };
const scope = { chainId: 42420, manager: MANAGER, key: (key: string) => `x:${key}`, label: (text: string) => text };

type Sent = { items: PendingValidatorPosition[]; keys: string[]; text: string };

function deps(heldIn: string[], opts: { failOn?: string } = {}) {
  const sent: Sent[] = [];
  const queries: unknown[][] = [];
  const reads: Array<[string, string]> = [];
  return {
    sent, queries, reads,
    deps: {
      query: async <T>(_sql: string, values: unknown[]) => {
        queries.push(values);
        return { rows: [{ market_id: "7", question: "Will BTC close above 100k?" }, { market_id: "8", question: "Will ETH <b>rise</b>?" }] as T[] };
      },
      hasPosition: async (marketId: string, wallet: string) => {
        reads.push([marketId, wallet]);
        if (marketId === opts.failOn) throw new Error("rpc");
        return heldIn.includes(marketId);
      },
      sendDigest: async (items: PendingValidatorPosition[], keyOf: (item: PendingValidatorPosition) => string, build: (group: PendingValidatorPosition[]) => string) => {
        sent.push({ items, keys: items.map(keyOf), text: build(items) });
        return items.length;
      },
      ownerTagLine: () => "@owner",
    },
  };
}

test("nothing is read when no seat change is announced (S1)", async () => {
  const run = deps(["7"]);
  assert.equal(await sendPendingValidatorPositionAlerts([], scope, run.deps), 0);
  assert.equal(run.queries.length, 0);
  assert.equal(run.reads.length, 0);
});

test("an incoming validator's positions are reported once per wallet and market, to the admin group", async () => {
  const run = deps(["8"]);
  assert.equal(await sendPendingValidatorPositionAlerts([change], scope, run.deps), 1);
  assert.deepEqual(run.reads, [["7", B], ["8", B]]);
  assert.deepEqual(run.queries[0], [42420, MANAGER.toLowerCase(), 18, 300]);
  assert.equal(run.sent.length, 1);
  assert.deepEqual(run.sent[0].keys, [`x:pending-validator-position:42420:${MANAGER.toLowerCase()}:${B}:8`]);
  assert.match(run.sent[0].text, /INCOMING VALIDATOR HOLDS A POSITION/);
  assert.match(run.sent[0].text, /seat 2 on Asset Oracle Verify, <code>0x2222…2222<\/code>, holds a position in this market/);
  assert.match(run.sent[0].text, /#8/);
  assert.match(run.sent[0].text, /ETH &lt;b&gt;rise&lt;\/b&gt;/);
  assert.match(run.sent[0].text, /can't vote on these markets/);
  assert.match(run.sent[0].text, /@owner$/);
});

test("no position means no message, and a failed read skips only that market", async () => {
  const quiet = deps([]);
  assert.equal(await sendPendingValidatorPositionAlerts([change], scope, quiet.deps), 0);
  assert.equal(quiet.sent.length, 0);

  const flaky = deps(["7", "8"], { failOn: "7" });
  assert.equal(await sendPendingValidatorPositionAlerts([change], scope, flaky.deps), 1);
  assert.deepEqual(flaky.sent[0].items.map((item) => item.marketId), ["8"]);
});

test("a blank or malformed incoming wallet is ignored", async () => {
  const run = deps(["7"]);
  assert.equal(await sendPendingValidatorPositionAlerts([{ ...change, replacement: "unknown" }], scope, run.deps), 0);
  assert.equal(run.queries.length, 0);
});

test("the message lists every market and names each wallet when several seats are affected", () => {
  const C = "0x3333333333333333333333333333333333333333";
  const text = pendingValidatorPositionText([
    { seat: 1, replacement: B, effectiveAtMs: 0, marketId: "7", question: "Q7" },
    { seat: 4, replacement: C, effectiveAtMs: 0, marketId: "9", question: "Q9" },
  ]);
  assert.match(text, /seats 1, 4/);
  assert.match(text, new RegExp(`Wallet in full: <code>${B}</code>`));
  assert.match(text, new RegExp(`Wallet in full: <code>${C}</code>`));
  assert.equal(pendingValidatorPositionKey({ seat: 1, replacement: B.toUpperCase().replace("0X", "0x"), effectiveAtMs: 0, marketId: "7", question: "" }, 97, "0xAA"),
    `pending-validator-position:97:0xaa:${B}:7`);
});
