import { strict as assert } from "node:assert";
import test, { after, afterEach, before, beforeEach } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalFetch = globalThis.fetch;
const originalToken = process.env.TELEGRAM_BOT_TOKEN;
const originalChat = process.env.TELEGRAM_CHAT_ID;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";

const { database } = await import("../config/database.js");
const { notifyOnce, sendTelegramMessage, telegramConfigured } = await import("./telegramNotifier.js");

if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;
const claimed = new Set<string>();

before(() => {
  // A tiny in-memory stand-in for the notification_log table.
  db.query = async (sql, values = []) => {
    if (sql.includes("INSERT INTO notification_log")) {
      const key = String(values[0]);
      if (claimed.has(key)) return { rows: [] };
      claimed.add(key);
      return { rows: [{ notification_key: key }] };
    }
    if (sql.includes("DELETE FROM notification_log")) {
      claimed.delete(String(values[0]));
      return { rows: [] };
    }
    return { rows: [] };
  };
});

beforeEach(() => {
  claimed.clear();
  process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
  process.env.TELEGRAM_CHAT_ID = "-1001234567890";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

after(() => {
  db.query = originalQuery;
  if (originalToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = originalToken;
  if (originalChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
  else process.env.TELEGRAM_CHAT_ID = originalChat;
});

test("nothing is sent when Telegram is not configured", async () => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("{}"); }) as typeof fetch;
  assert.equal(telegramConfigured(), false);
  await notifyOnce("key-a", "hello");
  assert.equal(await sendTelegramMessage("hello"), false);
  assert.equal(calls, 0);
});

test("an alert is sent to the configured group exactly once per key", async () => {
  const bodies: { url: string; chat_id: string; text: string }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
    bodies.push({ url: String(input), chat_id: body.chat_id, text: body.text });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  await notifyOnce("recommendation:abc", "Vote needed");
  await notifyOnce("recommendation:abc", "Vote needed");
  await notifyOnce("recommendation:def", "Vote needed too");

  assert.equal(bodies.length, 2);
  assert.match(bodies[0].url, /^https:\/\/api\.telegram\.org\/bot123:test-token\/sendMessage$/);
  assert.equal(bodies[0].chat_id, "-1001234567890");
  assert.equal(bodies[0].text, "Vote needed");
});

test("a failed send releases the key so the next run tries again", async () => {
  let attempt = 0;
  globalThis.fetch = (async () => {
    attempt++;
    return new Response("{}", { status: attempt === 1 ? 500 : 200 });
  }) as typeof fetch;

  await notifyOnce("refundable:5", "Refundable");
  assert.equal(attempt, 1);
  assert.equal(claimed.has("refundable:5"), false, "the key must be released after a failed send");

  await notifyOnce("refundable:5", "Refundable");
  assert.equal(attempt, 2);
  assert.equal(claimed.has("refundable:5"), true);
});

test("a network error never throws", async () => {
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await notifyOnce("published:9", "Live");
  assert.equal(claimed.has("published:9"), false);
});

test("a table message goes out as a rich message first", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => { urls.push(String(input)); return new Response("{}", { status: 200 }); }) as typeof fetch;
  const html = '<b>Done</b>\n<table border="1" data-w="2,6"><tr><th>#</th><th>Market</th></tr><tr><td>1</td><td>Q?</td></tr></table>';
  assert.equal(await sendTelegramMessage(html, { html: true }), true);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/sendRichMessage$/);
});

test("if the rich message is refused the same table is sent as a plain grid", async () => {
  const sent: { url: string; body: { text?: string } }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status: url.endsWith("/sendRichMessage") ? 404 : 200 });
  }) as typeof fetch;
  const html = '<table border="1" data-w="2,6"><tr><th>#</th><th>Market</th></tr><tr><td>1</td><td>Q?</td></tr></table>';
  assert.equal(await sendTelegramMessage(html, { html: true }), true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].url, /\/sendMessage$/);
  assert.match(sent[1].body.text ?? "", /^<pre>\+/);
});

test("TELEGRAM_RICH_TABLES=off skips the rich attempt", async () => {
  process.env.TELEGRAM_RICH_TABLES = "off";
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => { urls.push(String(input)); return new Response("{}", { status: 200 }); }) as typeof fetch;
  try {
    await sendTelegramMessage("<b>Hi</b>", { html: true });
  } finally {
    delete process.env.TELEGRAM_RICH_TABLES;
  }
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/sendMessage$/);
});
