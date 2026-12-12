import { strict as assert } from "node:assert";
import test, { after, afterEach, before, beforeEach } from "node:test";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalFetch = globalThis.fetch;
const originalToken = process.env.TELEGRAM_BOT_TOKEN;
const originalChat = process.env.TELEGRAM_CHAT_ID;
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";

const { database } = await import("../config/database.js");
const { BOT_APPROVAL_GRACE_MS, approvalItemsFromProposals, notifyOwnerBotCouldNotApprove, sendApprovalAlerts, sendDigestOnce } = await import("./botAlerts.js");

if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = originalDatabaseUrl;

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;
const claimed = new Set<string>();
const sent: Array<{ text: string; parse_mode?: string }> = [];

before(() => {
  // A tiny in-memory stand-in for the notification_log table.
  db.query = async (sql, values = []) => {
    const first = values[0];
    const keys = Array.isArray(first) ? first as string[] : first === undefined ? [] : [String(first)];
    if (sql.includes("SELECT notification_key")) {
      return { rows: keys.filter((key) => claimed.has(key)).map((key) => ({ notification_key: key })) };
    }
    if (sql.includes("INSERT INTO notification_log")) {
      const fresh = keys.filter((key) => !claimed.has(key));
      fresh.forEach((key) => claimed.add(key));
      return { rows: fresh.map((key) => ({ notification_key: key })) };
    }
    if (sql.includes("DELETE FROM notification_log")) {
      keys.forEach((key) => claimed.delete(key));
      return { rows: [] };
    }
    return { rows: [] };
  };
});

beforeEach(() => {
  claimed.clear();
  sent.length = 0;
  process.env.TELEGRAM_BOT_TOKEN = "123:test-token";
  process.env.TELEGRAM_CHAT_ID = "-1001234567890";
  // These tests read the plain message; the rich path is covered in telegramNotifier.test.ts.
  process.env.TELEGRAM_RICH_TABLES = "off";
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

after(() => {
  delete process.env.TELEGRAM_RICH_TABLES;
  db.query = originalQuery;
  if (originalToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = originalToken;
  if (originalChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
  else process.env.TELEGRAM_CHAT_ID = originalChat;
});

const HOUR = 3_600_000;
const NOW = Date.parse("2025-11-22T08:00:00.000Z");

function approvalItem(id: string, closesInHours: number, createdAgoMs: number) {
  return {
    id,
    question: `Market ${id}?`,
    closesAtMs: NOW + closesInHours * HOUR,
    stage: "approve" as const,
    createdMs: NOW - createdAgoMs,
  };
}

test("several markets are announced in one HTML table message", async () => {
  const items = [approvalItem("a", 10, 120_000), approvalItem("b", 12, 120_000), approvalItem("c", 8, 120_000)];
  await sendApprovalAlerts(items, NOW);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.parse_mode, "HTML");
  assert.match(sent[0]!.text, /3 new markets need your action/);
  assert.match(sent[0]!.text, /Market a\?/);
  assert.match(sent[0]!.text, /Market c\?/);
});

test("a batch that is still arriving is held back, then sent as one table", async () => {
  const stillArriving = [approvalItem("a", 10, 20_000), approvalItem("b", 10, 10_000)];
  await sendApprovalAlerts(stillArriving, NOW);
  assert.equal(sent.length, 0);
  await sendApprovalAlerts(stillArriving, NOW + 100_000);
  assert.equal(sent.length, 1);
});

test("an announced market is not announced again", async () => {
  const items = [approvalItem("a", 10, 120_000)];
  await sendApprovalAlerts(items, NOW);
  await sendApprovalAlerts(items, NOW + 60_000);
  assert.equal(sent.length, 1);
});

test("markets that already closed are left out", async () => {
  await sendApprovalAlerts([approvalItem("a", -1, 120_000)], NOW);
  assert.equal(sent.length, 0);
});

test("a reminder goes out once, in the hour before the approve-by time", async () => {
  // Closes in 3.5 hours, so the approve-by time is 30 minutes away: inside the reminder hour.
  const items = [approvalItem("a", 3.5, 120_000)];
  claimed.add("approval-needed:a");
  await sendApprovalAlerts(items, NOW);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /still waiting/);
  await sendApprovalAlerts(items, NOW + 60_000);
  assert.equal(sent.length, 1);
});

test("no reminder before the final hour", async () => {
  claimed.add("approval-needed:a");
  await sendApprovalAlerts([approvalItem("a", 10, 120_000)], NOW);
  assert.equal(sent.length, 0);
});

test("old one-message alerts are respected, so nothing is announced twice after the switch", async () => {
  claimed.add("approval-needed:a");
  await sendApprovalAlerts([approvalItem("a", 10, 120_000)], NOW);
  assert.equal(sent.length, 0);
});

test("a failed send is retried on the next run", async () => {
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  const items = [approvalItem("a", 10, 120_000)];
  await sendApprovalAlerts(items, NOW);
  assert.equal(claimed.size, 0);
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  await sendApprovalAlerts(items, NOW + 30_000);
  assert.equal(sent.length, 1);
});

test("more than twelve markets are split into several messages", async () => {
  const items = Array.from({ length: 14 }, (_, index) => approvalItem(`m${index}`, 10, 120_000));
  await sendApprovalAlerts(items, NOW);
  assert.equal(sent.length, 2);
});

test("sendDigestOnce announces each key once", async () => {
  const rows = [{ id: "1" }, { id: "2" }];
  const build = (group: Array<{ id: string }>) => `<b>${group.length} rows</b>`;
  assert.equal(await sendDigestOnce(rows, (row) => `k:${row.id}`, build, "validators"), 2);
  assert.equal(await sendDigestOnce(rows, (row) => `k:${row.id}`, build, "validators"), 0);
  assert.equal(sent.length, 1);
});

test("nothing is sent when Telegram is not configured", async () => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  await sendApprovalAlerts([approvalItem("a", 10, 120_000)], NOW);
  assert.equal(sent.length, 0);
});

test("only recent proposals that are waiting for approval become table rows", () => {
  const recent = new Date(NOW - 60_000).toISOString();
  const old = new Date(NOW - 30 * HOUR).toISOString();
  const closes = new Date(NOW + 10 * HOUR).toISOString();
  const items = approvalItemsFromProposals([
    { id: "1", question: "A <b>?", closesAt: closes, submittedAt: recent, status: "PENDING_APPROVAL" },
    { id: "2", question: "B?", closesAt: closes, submittedAt: old, status: "PENDING_APPROVAL" },
    { id: "3", question: "C?", closesAt: closes, submittedAt: recent, status: "APPROVED" },
  ], NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.id, "1");
  assert.equal(items[0]!.stage, "approve");
  assert.ok(!items[0]!.question.includes("<"));
});

// ------------------------------------------------ while the bot approves generated markets itself

function reviewItem(id: string, closesInHours: number, createdAgoMs: number) {
  return { ...approvalItem(id, closesInHours, createdAgoMs), stage: "review" as const };
}

test("while the bot approves markets itself, a market it is still working on is not sent to the owner", async () => {
  // 12 Dec 2026: the table went out two minutes after the markets were made, while the bot was approving them.
  const items = [reviewItem("a", 10, 2 * 60_000), reviewItem("b", 10, 2 * 60_000)];
  await sendApprovalAlerts(items, NOW, { botApproves: true });
  assert.equal(sent.length, 0);
  assert.equal(claimed.size, 0);
});

test("while the bot approves markets itself, a market still waiting after the grace period goes to the owner", async () => {
  const items = [reviewItem("a", 10, BOT_APPROVAL_GRACE_MS + 60_000)];
  await sendApprovalAlerts(items, NOW, { botApproves: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /1 new market needs your action/);
});

test("with automatic approval paused, new markets go to the owner as before", async () => {
  await sendApprovalAlerts([reviewItem("a", 10, 2 * 60_000)], NOW, { botApproves: false });
  assert.equal(sent.length, 1);
});

test("a market the bot could not approve is told once, with its reason, and not repeated in the table", async () => {
  await notifyOwnerBotCouldNotApprove("auto-approve-invalid:a", "<b>Not approved automatically</b>", { id: "a", stage: "review" });
  assert.equal(sent.length, 1);
  await sendApprovalAlerts([reviewItem("a", 10, BOT_APPROVAL_GRACE_MS + 60_000)], NOW, { botApproves: true });
  assert.equal(sent.length, 1);
});

test("a market the bot could not approve still gets the reminder before its approve-by time", async () => {
  await notifyOwnerBotCouldNotApprove("auto-approve-late:p", "<b>Could not be approved</b>", { id: "p", stage: "approve" });
  // Closes in 3.5 hours: the approve-by time is 30 minutes away, inside the reminder hour.
  await sendApprovalAlerts([approvalItem("p", 3.5, 5 * 60_000)], NOW, { botApproves: true });
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /still waiting/);
});

test("if the bot's message could not be sent, the market stays in the owner's table", async () => {
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  await notifyOwnerBotCouldNotApprove("auto-approve-invalid:a", "<b>Not approved automatically</b>", { id: "a", stage: "review" });
  assert.equal(claimed.has("admin|candidate-review:a") || claimed.has("candidate-review:a"), false);
});
