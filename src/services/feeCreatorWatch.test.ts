import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalFetch = globalThis.fetch;
const originalToken = process.env.TELEGRAM_BOT_TOKEN;
const originalChat = process.env.TELEGRAM_CHAT_ID;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";

const { database } = await import("../config/database.js");
const { buildUnexpectedCreatorAlert, findUnexpectedCreators, runFeeCreatorWatch, unexpectedCreatorReason } = await import("./feeCreatorWatch.js");

if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

const PROPOSER = "0x1111111111111111111111111111111111111111";
const BOT = "0x2222222222222222222222222222222222222222";
const MANAGER = "0x3333333333333333333333333333333333333333";
const TX = `0x${"ab".repeat(32)}`;

test("the proposer's own wallet is expected, in any letter case", () => {
  assert.equal(unexpectedCreatorReason(PROPOSER, { origin: "MANUAL", walletAddress: PROPOSER.toUpperCase().replace("0X", "0x") }), null);
});

test("any other creator is unexpected, with a reason", () => {
  assert.equal(unexpectedCreatorReason(BOT, { origin: "MANUAL", walletAddress: PROPOSER }), "Not the proposer's wallet");
  assert.equal(unexpectedCreatorReason(BOT, { origin: "AUTOMATED", walletAddress: null }), "Generated market, no creator due");
  assert.equal(unexpectedCreatorReason(BOT, { origin: "MANUAL", walletAddress: null }), "Proposal has no wallet");
  assert.equal(unexpectedCreatorReason(BOT, null), "Market not published by the bot");
});

test("only unexpected creators are reported", () => {
  const events = [
    { marketId: "7", creator: PROPOSER, txHash: TX, blockNumber: "10" },
    { marketId: "8", creator: BOT, txHash: TX, blockNumber: "11" },
  ];
  const expected = new Map([
    ["7", { origin: "MANUAL" as const, walletAddress: PROPOSER }],
    ["8", { origin: "MANUAL" as const, walletAddress: PROPOSER }],
  ]);
  const found = findUnexpectedCreators(events, expected);
  assert.equal(found.length, 1);
  assert.equal(found[0].marketId, "8");
  assert.equal(found[0].expected, PROPOSER);
});

test("the alert names the market, both wallets and the transaction", () => {
  const text = buildUnexpectedCreatorAlert(
    [{ marketId: "8", creator: BOT, expected: PROPOSER, reason: "Not the proposer's wallet", txHash: TX, blockNumber: "11" }],
    "https://scan.example/",
  );
  assert.match(text, /Market 8 got a creator the bot didn't expect/);
  assert.match(text, /0x2222…2222/);
  assert.match(text, /0x1111…1111/);
  assert.match(text, new RegExp(`https://scan.example/tx/${TX}`));
  assert.doesNotMatch(text, /<script/);
});

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;
const sent: string[] = [];
let cursor: bigint | null = null;
const findings: Array<Record<string, unknown>> = [];
const claimed = new Set<string>();

before(() => {
  process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
  process.env.TELEGRAM_CHAT_ID = "-1001234567890";
  process.env.TELEGRAM_RICH_TABLES = "off";
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(JSON.parse(String(init?.body)).text));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  // A small in-memory stand-in for the tables this watch and the notifier use.
  db.query = async (sql, values = []) => {
    if (sql.includes("INSERT INTO fee_creator_watch_cursors")) {
      cursor ??= BigInt(String(values[2]));
      return { rows: [] };
    }
    if (sql.includes("SELECT last_scanned_block")) return { rows: [{ last_scanned_block: String(cursor) }] };
    if (sql.includes("UPDATE fee_creator_watch_cursors")) { cursor = BigInt(String(values[2])); return { rows: [] }; }
    if (sql.includes("market_chain_publications")) {
      return { rows: [{ market_id: "7", origin: "MANUAL", wallet: PROPOSER }, { market_id: "8", origin: "MANUAL", wallet: PROPOSER }] };
    }
    if (sql.includes("INSERT INTO fee_creator_findings")) {
      const [, , market_id, creator, expected, reason, tx_hash, block_number] = values;
      if (!findings.some((row) => row.market_id === market_id)) findings.push({ market_id, creator, expected, reason, tx_hash, block_number: String(block_number) });
      return { rows: [] };
    }
    if (sql.includes("FROM fee_creator_findings")) return { rows: findings };
    const first = values[0];
    const keys = Array.isArray(first) ? first as string[] : first === undefined ? [] : [String(first)];
    if (sql.includes("SELECT notification_key")) return { rows: keys.filter((key) => claimed.has(key)).map((key) => ({ notification_key: key })) };
    if (sql.includes("INSERT INTO notification_log")) {
      const fresh = keys.filter((key) => !claimed.has(key));
      fresh.forEach((key) => claimed.add(key));
      return { rows: fresh.map((key) => ({ notification_key: key })) };
    }
    if (sql.includes("DELETE FROM notification_log")) { keys.forEach((key) => claimed.delete(key)); return { rows: [] }; }
    return { rows: [] };
  };
});

after(() => {
  db.query = originalQuery;
  globalThis.fetch = originalFetch;
  delete process.env.TELEGRAM_RICH_TABLES;
  if (originalToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = originalToken;
  if (originalChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
  else process.env.TELEGRAM_CHAT_ID = originalChat;
});

test("a scan alerts the admin group once about an unexpected creator, and not about the proposer's own", async () => {
  const ranges: Array<[bigint, bigint]> = [];
  const publicClient = {
    getBlockNumber: async () => 5_003n,
    getLogs: async (args: { fromBlock: bigint; toBlock: bigint }) => {
      ranges.push([args.fromBlock, args.toBlock]);
      if (args.fromBlock > 4_100n || args.toBlock < 4_100n) return [];
      return [
        { args: { marketId: 7n, creator: PROPOSER as `0x${string}` }, transactionHash: TX, blockNumber: 4_100n },
        { args: { marketId: 8n, creator: BOT as `0x${string}` }, transactionHash: TX, blockNumber: 4_100n },
      ];
    },
  };
  const run = () => runFeeCreatorWatch({
    publicClient,
    chainId: 42421,
    manager: MANAGER,
    explorerUrl: "https://scan.example",
    scopeKey: (key) => key,
    scopeLabel: (html) => html,
    startBlock: 4_000n,
  });
  await run();
  // Starts at the deployment block and stops 3 blocks short of the head.
  assert.equal(ranges[0][0], 4_000n);
  assert.equal(cursor, 5_000n);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].market_id, "8");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Market 8 got a creator the bot didn't expect/);
  // The next run finds nothing new and does not repeat the alert.
  await run();
  assert.equal(sent.length, 1);
});
