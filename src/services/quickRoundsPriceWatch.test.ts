import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalFetch = globalThis.fetch;
const originalToken = process.env.TELEGRAM_BOT_TOKEN;
const originalChat = process.env.TELEGRAM_CHAT_ID;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
// Notes the database doesn't take are kept in a file: give the tests their own.
const pendingDir = mkdtempSync(join(tmpdir(), "quick-rounds-watch-test-"));
process.env.QUICK_ROUNDS_PENDING_FILE = join(pendingDir, "own-prices.json");

const { database } = await import("../config/database.js");
const { SEND_UNSAVED_AFTER_SECONDS, buildOutsidePriceAlert, checkRecordedPrices, classifyRecordedPrice, gapBps, readPendingOwnPrices, rememberOwnPrices, sendWithoutSavedNote } = await import("./quickRoundsPriceWatch.js");

if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

const T = 1_796_000_100; // a 5-minute boundary
const CONTRACT = "0x4444444444444444444444444444444444444444";
const PRICE = 9_000_000_000_000n; // $90,000.00

test("a price the bot sent is its own; one it didn't send is reported; older prices are not judged", () => {
  assert.equal(classifyRecordedPrice({ time: T, onchainPrice: PRICE, ownPrices: [PRICE], watchStartedAt: T - 300 }).kind, "ours");
  assert.equal(classifyRecordedPrice({ time: T, onchainPrice: PRICE + 1n, ownPrices: [PRICE], watchStartedAt: T - 300 }).kind, "outside-bot");
  assert.equal(classifyRecordedPrice({ time: T, onchainPrice: PRICE, ownPrices: [], watchStartedAt: T - 300 }).kind, "outside-bot");
  assert.equal(classifyRecordedPrice({ time: T, onchainPrice: PRICE + 1n, ownPrices: [], watchStartedAt: T }).kind, "before-watch");
});

test("the gap is in basis points of the public price", () => {
  assert.equal(gapBps(9_090_000_000_000n, PRICE), 100);
  assert.equal(gapBps(8_910_000_000_000n, PRICE), 100);
  assert.equal(gapBps(PRICE, 0n), 0);
});

test("the alert gives the recorded price, the public price and the gap", () => {
  const text = buildOutsidePriceAlert({ label: "BTC", time: T, onchainPrice: 9_180_000_000_000n, reference: PRICE });
  assert.match(text, /BTC price for \d\d:\d\d UTC wasn't recorded by the bot/);
  assert.match(text, /\$91,800/);
  assert.match(text, /\$90,000/);
  assert.match(text, /2\.00%/);
  assert.match(buildOutsidePriceAlert({ label: "BTC", time: T, onchainPrice: PRICE, reference: null }), /couldn't read/);
  assert.doesNotMatch(text, /5% check/);
  assert.match(buildOutsidePriceAlert({ label: "BTC", time: T, onchainPrice: PRICE, reference: PRICE, guardSkipped: true }), /5% check didn't apply/);
});

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;
const sent: string[] = [];
const own: Array<{ boundary: string; price: string }> = [];
const checks = new Map<string, string>();
let startedAt: string | null = null;
const claimed = new Set<string>();

before(() => {
  process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
  process.env.TELEGRAM_CHAT_ID = "-1001234567890";
  process.env.TELEGRAM_RICH_TABLES = "off";
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(JSON.parse(String(init?.body)).text));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  // A small in-memory stand-in for the watch's tables and the notification log.
  db.query = async (sql, values = []) => {
    if (sql.includes("DELETE FROM quick_round")) return { rows: [] };
    if (sql.includes("INSERT INTO quick_round_own_prices")) {
      const times = values[1] as string[];
      const prices = values[2] as string[];
      times.forEach((boundary, index) => own.push({ boundary, price: prices[index]! }));
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO quick_round_watch_start")) { startedAt ??= String(values[1]); return { rows: [] }; }
    if (sql.includes("FROM quick_round_watch_start")) return { rows: startedAt === null ? [] : [{ started_at: startedAt }] };
    if (sql.includes("FROM quick_round_price_checks")) {
      return { rows: (values[1] as string[]).filter((boundary) => checks.has(boundary)).map((boundary) => ({ boundary })) };
    }
    if (sql.includes("FROM quick_round_own_prices")) {
      return { rows: own.filter((row) => (values[1] as string[]).includes(row.boundary)) };
    }
    if (sql.includes("INSERT INTO quick_round_price_checks")) { checks.set(String(values[1]), String(values[2])); return { rows: [] }; }
    const key = values[0] === undefined ? undefined : String(values[0]);
    if (sql.includes("SELECT 1 FROM notification_log")) return { rows: key && claimed.has(key) ? [{}] : [] };
    if (sql.includes("INSERT INTO notification_log")) {
      if (!key || claimed.has(key)) return { rows: [] };
      claimed.add(key);
      return { rows: [{ notification_key: key }] };
    }
    if (sql.includes("DELETE FROM notification_log")) { if (key) claimed.delete(key); return { rows: [] }; }
    return { rows: [] };
  };
});

after(() => {
  db.query = originalQuery;
  rmSync(pendingDir, { recursive: true, force: true });
  delete process.env.QUICK_ROUNDS_PENDING_FILE;
  globalThis.fetch = originalFetch;
  delete process.env.TELEGRAM_RICH_TABLES;
  if (originalToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = originalToken;
  if (originalChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
  else process.env.TELEGRAM_CHAT_ID = originalChat;
});

test("runs: old prices are skipped, the bot's own pass quietly, and a price it didn't send is reported once", async () => {
  const run = (nowSeconds: number, recorded: Map<number, bigint>) => checkRecordedPrices({
    asset: "BTC",
    label: "BTC",
    contract: CONTRACT,
    nowSeconds,
    recorded,
    readReference: async () => PRICE,
  });
  // First run starts the watch; the price already on-chain came from the bot's earlier version.
  await run(T + 90, new Map([[T, PRICE]]));
  assert.equal(sent.length, 0);
  assert.equal(checks.get(String(T)), "before-watch");

  // The bot records the next boundary itself.
  await rememberOwnPrices(CONTRACT, [{ time: T + 300, price: PRICE }]);
  await run(T + 390, new Map([[T, PRICE], [T + 300, PRICE]]));
  assert.equal(sent.length, 0);
  assert.equal(checks.get(String(T + 300)), "ours");

  // Someone else records the boundary after that, 2% off the public price.
  const tilted = 9_180_000_000_000n;
  await run(T + 690, new Map([[T, PRICE], [T + 300, PRICE], [T + 600, tilted]]));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /wasn't recorded by the bot/);
  assert.match(sent[0]!, /2\.00%/);
  assert.equal(checks.get(String(T + 600)), "outside-bot");

  // Later runs don't repeat it.
  await run(T + 750, new Map([[T + 600, tilted]]));
  assert.equal(sent.length, 1);
});

test("a price is held back while its note can't be saved, and sent anyway near its refund time", () => {
  assert.equal(sendWithoutSavedNote([T], T + 120), false);
  assert.equal(sendWithoutSavedNote([T + 300, T], T + SEND_UNSAVED_AFTER_SECONDS - 1), false);
  assert.equal(sendWithoutSavedNote([T + 300, T], T + SEND_UNSAVED_AFTER_SECONDS), true);
});

test("incident 15 Dec: the note is retried, kept on the server when the database is full, and the bot's own price isn't reported", async () => {
  const file = process.env.QUICK_ROUNDS_PENDING_FILE!;
  const full = new Error("(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15");
  const working = db.query;
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  const boundary = T + 3_000;
  const price = 4_540_060_000_000n; // $45,400.60

  // The database refuses twice, then takes the note: saved, after two waits.
  let refusals = 0;
  db.query = async (sql, values) => {
    if (sql.includes("INSERT INTO quick_round_own_prices") && refusals < 2) { refusals++; throw full; }
    return working(sql, values);
  };
  assert.equal(await rememberOwnPrices(CONTRACT, [{ time: boundary, price }], { sleep }), true);
  assert.deepEqual(waits, [1_000, 3_000]);
  assert.ok(own.some((row) => row.boundary === String(boundary)));
  assert.equal(existsSync(file), false);

  // The database refuses every try: not saved, so the note is kept in the file instead.
  const later = boundary + 300;
  db.query = async (sql, values) => {
    if (sql.includes("INSERT INTO quick_round_own_prices")) throw full;
    return working(sql, values);
  };
  assert.equal(await rememberOwnPrices(CONTRACT, [{ time: later, price }], { sleep }), false);
  assert.equal(readPendingOwnPrices(file).length, 1);
  assert.ok(!own.some((row) => row.boundary === String(later)));

  // Next run, the database still won't take it, but the check reads the file: the bot's own price is not reported.
  const before = sent.length;
  const run = (nowSeconds: number) => checkRecordedPrices({
    asset: "BTC", label: "BTC", contract: CONTRACT, nowSeconds,
    recorded: new Map([[later, price]]), readReference: async () => price,
  });
  await run(later + 60);
  assert.equal(sent.length, before);
  assert.equal(checks.get(String(later)), "ours");
  assert.equal(readPendingOwnPrices(file).length, 1);

  // Once the database takes notes again, the kept note is saved and the file emptied.
  db.query = working;
  checks.delete(String(later));
  await run(later + 90);
  assert.ok(own.some((row) => row.boundary === String(later)));
  assert.equal(readPendingOwnPrices(file).length, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});
