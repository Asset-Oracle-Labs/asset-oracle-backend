import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { ACCOUNT_TOOLS, checkComment, practicePoints, referralCode } = await import("./accountTools.js");
const { mcpTools } = await import("./tools.js");
const { ToolError } = await import("./protocol.js");

const tool = (name: string) => ACCOUNT_TOOLS.find((item) => item.name === name)!;
const context = { siteUrl: "https://assetoracleapp.xyz", rawTransactions: true, now: Date.now() };
const params = (result: Record<string, unknown>) => new URL(String(result.signLink));

test("the account tools are offered on both networks, prepare only, and none moderates or administers", () => {
  for (const network of ["testnet", "mainnet"]) {
    const names = mcpTools(network).map((item) => item.name);
    for (const item of ACCOUNT_TOOLS) assert.ok(names.includes(item.name), `${item.name} on ${network}`);
  }
  for (const item of ACCOUNT_TOOLS) {
    assert.equal(item.readOnly, false, item.name);
    assert.match(item.name, /^prepare_/);
  }
  assert.equal(ACCOUNT_TOOLS.some((item) => /admin|owner|hide|moderat|adjust|review/.test(item.name)), false);
});

test("comments, practice points and referral codes take only what the site takes", () => {
  assert.equal(checkComment("  YES,   the   rate   is   rising  "), "YES, the rate is rising");
  for (const bad of ["x", "see https://scam.example", "join t.me/free", "a".repeat(281)]) assert.throws(() => checkComment(bad), ToolError, bad);
  assert.equal(practicePoints(500), 500);
  for (const bad of [0, 501, 1.5, -3]) assert.throws(() => practicePoints(bad), ToolError, String(bad));
  assert.equal(referralCode(" ab12-x "), "AB12-X");
  for (const bad of ["", "has space", "x".repeat(33), "<b>"]) assert.throws(() => referralCode(bad), ToolError, bad);
});

test("a daily limit, its removal and a break each open the setting with it filled in", async () => {
  const limit = params(await tool("prepare_play_limit").run({ dailyLimit: 50 }, context));
  assert.equal(limit.pathname, "/portfolio/balance");
  assert.equal(limit.searchParams.get("limit"), "50");
  assert.equal(limit.searchParams.get("via"), "agent");
  assert.equal(params(await tool("prepare_play_limit").run({ dailyLimit: null }, context)).searchParams.get("limit"), "none");
  const rest = params(await tool("prepare_play_limit").run({ breakKind: "cool-off", breakDays: 7 }, context));
  assert.equal(rest.searchParams.get("break"), "cool-off");
  assert.equal(rest.searchParams.get("days"), "7");
  const rejects = (args: Record<string, unknown>) => assert.rejects(tool("prepare_play_limit").run(args, context), ToolError);
  await rejects({});
  await rejects({ dailyLimit: 50, breakKind: "cool-off", breakDays: 7 });
  await rejects({ breakKind: "cool-off", breakDays: 182 });
  await rejects({ breakKind: "exclusion", breakDays: 7 });
  await rejects({ breakDays: 7 });
});

test("a referral link is made or joined on the Referrals page, and Telegram alerts are mainnet's only", async () => {
  const join = params(await tool("prepare_referral").run({ code: "friend7" }, context));
  assert.equal(join.pathname, "/referrals/my-link");
  assert.equal(join.searchParams.get("ref"), "FRIEND7");
  assert.equal(params(await tool("prepare_referral").run({}, context)).searchParams.get("ref"), null);
  await assert.rejects(tool("prepare_telegram_alerts").run({}, context), (error: unknown) => error instanceof ToolError && /mainnet only/.test(error.message));
});
