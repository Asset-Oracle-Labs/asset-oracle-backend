import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { botLooksDown, botDownMessage, checkBotQuiet } = await import("./botQuietAlert.js");

const now = Date.parse("2026-12-20T07:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000);

test("the bot counts as down after 15 quiet minutes, and not when it has been off for a day", () => {
  assert.equal(botLooksDown(ago(5), now), false);
  assert.equal(botLooksDown(ago(14), now), false);
  assert.equal(botLooksDown(ago(15), now), true);
  assert.equal(botLooksDown(ago(7 * 60), now), true);
  assert.equal(botLooksDown(ago(25 * 60), now), false);
  assert.equal(botLooksDown(null, now), false);
});

test("the message says plainly that the bot is not working", () => {
  const text = botDownMessage("testnet", new Date("2026-12-19T23:52:53Z"), now);
  assert.match(text, /Zada is not working/);
  assert.match(text, /testnet bot service/);
  assert.match(text, /12:52 AM Lagos time/);
  assert.doesNotMatch(text, /evidence/i);
});

test("sends once per stop, keyed on when the bot last worked", async () => {
  const sent: string[] = [];
  const send = async (key: string) => { sent.push(key); return true; };
  const db = (last: Date | null) => ({
    query: async (sql: string) => ({ rows: [{ last: sql.includes("to_regclass") ? "bot_job_runs" : last }] }),
  });
  assert.equal(await checkBotQuiet(db(ago(30)), now, send), true);
  assert.equal(await checkBotQuiet(db(ago(3)), now, send), false);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^bot-down:\w+:2026-12-20T06:30:00\.000Z$/);
  const missing = { query: async () => ({ rows: [{ last: null }] }) };
  assert.equal(await checkBotQuiet(missing, now, send), false);
});
