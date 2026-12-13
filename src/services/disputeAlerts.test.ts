import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";

let alerts: typeof import("./disputeAlerts.js");
let digests: typeof import("./botDigests.js");
const originalDatabaseUrl = process.env.DATABASE_URL;
before(async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  alerts = await import("./disputeAlerts.js");
  digests = await import("./botDigests.js");
});
after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const HOUR = 3_600_000;
const filed = Date.UTC(2026, 11, 12, 10);
const deadline = filed + 7 * 24 * HOUR;

test("the team aims to decide a dispute within 48 hours, never past the contract's deadline (deep audit D2)", () => {
  assert.equal(alerts.disputeTargetMs(filed, deadline), filed + 48 * HOUR);
  assert.equal(alerts.disputeTargetMs(filed, filed + 10 * HOUR), filed + 10 * HOUR);
});

test("a dispute is new, then halfway at 24 hours, then overdue at 48 hours", () => {
  assert.equal(alerts.disputeStage(filed, deadline, filed), "new");
  assert.equal(alerts.disputeStage(filed, deadline, filed + 23 * HOUR), "new");
  assert.equal(alerts.disputeStage(filed, deadline, filed + 24 * HOUR), "halfway");
  assert.equal(alerts.disputeStage(filed, deadline, filed + 47 * HOUR), "halfway");
  assert.equal(alerts.disputeStage(filed, deadline, filed + 48 * HOUR), "overdue");
});

test("the validators' message shows the 48-hour target and the deadline; the owner's names the refund risk", () => {
  digests.setMentionGroups({ owners: [{ name: "Boss", id: 2 }], creators: [], validators: [{ name: "Val", id: 1 }] });
  const item = { marketId: "9", question: "Q?", decideByMs: deadline, targetMs: filed + 48 * HOUR };
  const first = digests.buildDisputeDigest([item]);
  assert.match(first, /Decide by/);
  assert.match(first, /Deadline/);
  assert.match(first, /within 48 hours/);
  assert.match(first, /Validators: <a href="tg:\/\/user\?id=1">Val<\/a>/);
  assert.match(digests.buildDisputeReminder([item]), /still waiting for votes/);
  const overdue = digests.buildDisputeOverdueDigest([item]);
  assert.match(overdue, /gone past the 48-hour target/);
  assert.match(overdue, /every staker is refunded/);
  assert.match(overdue, /Owner: <a href="tg:\/\/user\?id=2">Boss<\/a>/);
  digests.setMentionGroups(undefined);
});

test("a validator's personal message names the market and the time to vote by", () => {
  const post = alerts.personalDisputeText({ marketId: "9", question: "Will <b>X</b> happen?", decideByMs: deadline, targetMs: filed + 48 * HOUR }, "https://example.test");
  assert.match(post.text, /Market #9 was disputed/);
  assert.doesNotMatch(post.text, /<b>X<\/b>/);
  assert.match(post.text, /14 Dec/);
  assert.deepEqual(post.buttons, [[{ text: "⚖️ Open the Validators page", url: "https://example.test/validators" }]]);
});
