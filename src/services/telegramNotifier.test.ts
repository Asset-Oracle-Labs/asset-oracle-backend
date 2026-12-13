import { strict as assert } from "node:assert";
import test, { after, afterEach, before, beforeEach } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalFetch = globalThis.fetch;
const originalToken = process.env.TELEGRAM_BOT_TOKEN;
const originalChat = process.env.TELEGRAM_CHAT_ID;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";

const { database } = await import("../config/database.js");
const { notifyOnce, sendTelegramMessage, telegramChatId, telegramConfigured } = await import("./telegramNotifier.js");
const notifierExtras = await import("./telegramNotifier.js");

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
  assert.equal(telegramConfigured("validators"), false);
  await notifyOnce("key-a", "hello", "validators");
  assert.equal(await sendTelegramMessage("hello", { audience: "validators" }), false);
  assert.equal(calls, 0);
});

test("an alert is sent to the configured group exactly once per key", async () => {
  const bodies: { url: string; chat_id: string; text: string }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
    bodies.push({ url: String(input), chat_id: body.chat_id, text: body.text });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  await notifyOnce("recommendation:abc", "Vote needed", "validators");
  await notifyOnce("recommendation:abc", "Vote needed", "validators");
  await notifyOnce("recommendation:def", "Vote needed too", "validators");

  assert.equal(bodies.length, 2);
  assert.match(bodies[0].url, /^https:\/\/api\.telegram\.org\/bot123:test-token\/sendMessage$/);
  assert.equal(bodies[0].chat_id, "-1001234567890");
  assert.match(bodies[0].text, /^<b>(🧪 TESTNET|🟢 MAINNET)<\/b>\nVote needed$/);
});

test("a failed send releases the key so the next run tries again", async () => {
  let attempt = 0;
  globalThis.fetch = (async () => {
    attempt++;
    return new Response("{}", { status: attempt === 1 ? 500 : 200 });
  }) as typeof fetch;

  await notifyOnce("refundable:5", "Refundable", "validators");
  assert.equal(attempt, 1);
  assert.equal(claimed.has("validators|refundable:5"), false, "the key must be released after a failed send");

  await notifyOnce("refundable:5", "Refundable", "validators");
  assert.equal(attempt, 2);
  assert.equal(claimed.has("validators|refundable:5"), true);
});

test("a network error never throws", async () => {
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await notifyOnce("published:9", "Live", "validators");
  assert.equal(claimed.has("validators|published:9"), false);
});

test("a table message goes out as a rich message first", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => { urls.push(String(input)); return new Response("{}", { status: 200 }); }) as typeof fetch;
  const html = '<b>Done</b>\n<table border="1" data-w="2,6"><tr><th>#</th><th>Market</th></tr><tr><td>1</td><td>Q?</td></tr></table>';
  assert.equal(await sendTelegramMessage(html, { html: true, audience: "validators" }), true);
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
  assert.equal(await sendTelegramMessage(html, { html: true, audience: "validators" }), true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].url, /\/sendMessage$/);
  assert.match(sent[1].body.text ?? "", /^<b>(🧪 TESTNET|🟢 MAINNET)<\/b>\n<pre>\+/);
});

test("TELEGRAM_RICH_TABLES=off skips the rich attempt", async () => {
  process.env.TELEGRAM_RICH_TABLES = "off";
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => { urls.push(String(input)); return new Response("{}", { status: 200 }); }) as typeof fetch;
  try {
    await sendTelegramMessage("<b>Hi</b>", { html: true, audience: "validators" });
  } finally {
    delete process.env.TELEGRAM_RICH_TABLES;
  }
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/sendMessage$/);
});

test("two groups: each audience goes to its own chat, falling back to TELEGRAM_CHAT_ID", async () => {
  assert.equal(telegramChatId("admin", { TELEGRAM_ADMIN_CHAT_ID: "-100admin", TELEGRAM_CHAT_ID: "-100old" }), "-100admin");
  assert.equal(telegramChatId("validators", { TELEGRAM_ADMIN_CHAT_ID: "-100admin", TELEGRAM_CHAT_ID: "-100old" }), "-100old");
  assert.equal(telegramChatId("validators", { TELEGRAM_VALIDATORS_CHAT_ID: "-100val" }), "-100val");
  assert.equal(telegramChatId("admin", {}), null);

  process.env.TELEGRAM_ADMIN_CHAT_ID = "-100admin";
  process.env.TELEGRAM_VALIDATORS_CHAT_ID = "-100val";
  const chats: string[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    chats.push((JSON.parse(String(init?.body)) as { chat_id: string }).chat_id);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    await notifyOnce("low-gas:1", "Low gas", "admin");
    await notifyOnce("recommendation:z", "Vote", "validators");
    // The same key in the other group is a separate message.
    await notifyOnce("evidence:1", "Owner: collect", "admin");
    await notifyOnce("evidence:1", "Validators: research", "validators");
    assert.deepEqual(chats, ["-100admin", "-100val", "-100admin", "-100val"]);
  } finally {
    delete process.env.TELEGRAM_ADMIN_CHAT_ID;
    delete process.env.TELEGRAM_VALIDATORS_CHAT_ID;
  }
});

test("a key announced before the split (no group prefix) is not announced again", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("{}", { status: 200 }); }) as typeof fetch;
  const query = db.query;
  db.query = async (sql, values = []) => {
    if (sql.includes("SELECT 1 FROM notification_log")) return { rows: ([] as unknown[]).concat(values[0]).includes("reminder:7") ? [{}] : [] };
    return query(sql, values);
  };
  try {
    await notifyOnce("reminder:7", "Vote soon", "validators");
    assert.equal(calls, 0);
  } finally {
    db.query = query;
  }
});

test("the team group reads its old social setting, and the main channel is mainnet's own", () => {
  const { labelFor } = notifierExtras;
  assert.equal(telegramChatId("team", { TELEGRAM_SOCIAL_CHAT_ID: "-100social" }), "-100social");
  assert.equal(telegramChatId("team", { TELEGRAM_TEAM_CHAT_ID: "-100team", TELEGRAM_SOCIAL_CHAT_ID: "-100social" }), "-100team");
  assert.equal(telegramChatId("team", { TELEGRAM_CHAT_ID: "-100admin" }), null);
  assert.equal(telegramChatId("channel", {}, "mainnet"), "-1004396188105");
  assert.equal(telegramChatId("channel", {}, "testnet"), null);
  assert.equal(telegramChatId("channel", { TELEGRAM_CHANNEL_CHAT_ID: "off" }, "mainnet"), null);
  assert.equal(telegramChatId("channel", { TELEGRAM_CHANNEL_CHAT_ID: "-100test" }, "testnet"), "-100test");
  assert.equal(labelFor("hi", true, "channel", "mainnet"), "hi");
  assert.match(labelFor("hi", true, "team", "mainnet"), /MAINNET/);
});

test("a channel post goes out as a picture with buttons, and as text with the same buttons if the picture fails", async () => {
  const { notifyPostOnce } = notifierExtras;
  const post = { text: "⭐ <b>Market of the day</b>", buttons: [[{ text: "⭐ Predict", url: "https://ao.test/markets/1" }]] };
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as typeof fetch;
  process.env.TELEGRAM_CHANNEL_CHAT_ID = "-100channel";
  try {
    assert.equal(await notifyPostOnce("motd:1", post, async () => Buffer.from("png"), "channel"), true);
    assert.match(calls[0].url, /sendPhoto$/);
    const form = calls[0].body as FormData;
    assert.equal(form.get("chat_id"), "-100channel");
    assert.deepEqual(JSON.parse(String(form.get("reply_markup"))), { inline_keyboard: post.buttons });
    assert.equal(await notifyPostOnce("motd:1", post, async () => Buffer.from("png"), "channel"), true);
    assert.equal(calls.length, 1);
    assert.equal(await notifyPostOnce("motd:2", post, async () => null, "channel"), true);
    assert.match(calls[1].url, /sendMessage$/);
    assert.deepEqual(JSON.parse(String(calls[1].body)).reply_markup, { inline_keyboard: post.buttons });
  } finally {
    delete process.env.TELEGRAM_CHANNEL_CHAT_ID;
  }
});

test("testnet sends only today's biggest question and the market of the day", () => {
  const { scheduledPostOn } = notifierExtras;
  assert.equal(scheduledPostOn("biggest-question", "testnet"), true);
  assert.equal(scheduledPostOn("market-of-the-day", "testnet"), true);
  assert.equal(scheduledPostOn("recap", "testnet"), false);
  assert.equal(scheduledPostOn("winners", "testnet"), false);
  for (const post of ["biggest-question", "market-of-the-day", "recap", "winners"] as const) assert.equal(scheduledPostOn(post, "mainnet"), true);
});

test("testnet's main channel follows TELEGRAM_CHANNEL_CHAT_ID, and off stops it", () => {
  assert.equal(telegramChatId("channel", {}, "testnet"), null);
  assert.equal(telegramChatId("channel", { TELEGRAM_CHANNEL_CHAT_ID: "-1004396188105" }, "testnet"), "-1004396188105");
  assert.equal(telegramChatId("channel", { TELEGRAM_CHANNEL_CHAT_ID: "off" }, "testnet"), null);
});
