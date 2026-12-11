import { strict as assert } from "node:assert";
import test from "node:test";
import {
  APPROVAL_LEAD_MS,
  DIGEST_MAX_WAIT_MS,
  DIGEST_ROWS_PER_MESSAGE,
  DIGEST_QUIET_PERIOD_MS,
  approveByMs,
  buildApprovalDigest,
  buildApprovalReminder,
  buildExpiredDigest,
  buildFinalizedDigest,
  votesRule,
  onchainResultMismatch,
  buildResultMismatchDigest,
  buildPublishedDigest,
  buildRefundableDigest,
  buildDecideDigest,
  buildVoteDigest,
  buildVoteReminder,
  chunkRows,
  digestReady,
  escapeHtml,
  formatShortLagos,
  renderTable,
  plainHtml,
  richHtml,
  voteByMs,
  type ApprovalItem,
} from "./botDigests.js";

const HOUR = 3_600_000;
// Sat 22 Nov 2025, 12:00 UTC is 13:00 in Lagos (UTC+1).
const CLOSE = Date.parse("2025-11-22T12:00:00.000Z");

function item(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return { id: "a1", question: "Will Arsenal beat Chelsea in regular time?", closesAtMs: CLOSE, stage: "approve", createdMs: 0, ...overrides };
}

test("approve-by is 3 hours before close and vote-by is 15 minutes before the window ends", () => {
  assert.equal(APPROVAL_LEAD_MS, 3 * HOUR);
  assert.equal(approveByMs(CLOSE), CLOSE - 3 * HOUR);
  assert.equal(voteByMs(CLOSE, 3 * HOUR), CLOSE + 3 * HOUR - 15 * 60_000);
});

test("times are shown in Lagos time", () => {
  assert.equal(formatShortLagos(CLOSE), "Sat 22 13:00");
});

test("renderTable draws a grid with lines between columns and rows, wraps long cells and cuts them after three lines", () => {
  const table = renderTable(
    [{ header: "ID", width: 4 }, { header: "Market", width: 10 }],
    [["#1", "Will it rain tomorrow in Lagos?"], ["#12", "Short"]],
  );
  assert.deepEqual(table.split("\n"), [
    "+------+------------+",
    "| ID   | Market     |",
    "+------+------------+",
    "| #1   | Will it    |",
    "|      | rain       |",
    "|      | tomorrow…  |",
    "+------+------------+",
    "| #12  | Short      |",
    "+------+------------+",
  ]);
});

test("every line of a table is the same width, so the lines meet", () => {
  const text = buildVoteDigest([
    { marketId: "31", question: "Will XRP trade above 0.96 USD on 16 November 2026?", outcome: "NO", observedValue: 0.9573, targetValue: 0.96, comparison: "ABOVE", provider: "coingecko", voteByMs: CLOSE },
    { marketId: "32", question: "Will BNB trade above 590 USD on 16 November 2026?", outcome: "NO", observedValue: 589.8984, targetValue: 590, comparison: "ABOVE", provider: "coingecko", voteByMs: CLOSE },
  ]);
  const plain = plainHtml(text);
  const block = plain.slice(plain.indexOf("<pre>") + 5, plain.indexOf("</pre>")).replace(/&gt;/g, ">");
  const widths = new Set(block.split("\n").map((line) => line.length));
  assert.equal(widths.size, 1);
  // Narrow enough for a phone screen.
  assert.ok([...widths][0]! <= 72);
});

test("a table with no rows still closes its box", () => {
  const lines = renderTable([{ header: "ID", width: 4 }], []).split("\n");
  assert.equal(lines[lines.length - 1], "+------+");
});

test("escapeHtml protects the characters Telegram reads as markup", () => {
  assert.equal(escapeHtml("a < b & c > d"), "a &lt; b &amp; c &gt; d");
});

test("chunkRows splits long lists into messages", () => {
  const groups = chunkRows([1, 2, 3, 4, 5], 2);
  assert.deepEqual(groups, [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunkRows([], 2), []);
});

test("a batch is sent once it has been quiet for the quiet period", () => {
  const now = 10 * 60_000;
  assert.equal(digestReady([{ createdMs: now - 30_000 }], now), false);
  assert.equal(digestReady([{ createdMs: now - DIGEST_QUIET_PERIOD_MS }], now), true);
  assert.equal(digestReady([], now), false);
});

test("a batch is never held longer than the maximum wait", () => {
  const now = 30 * 60_000;
  // New items keep arriving, but the oldest has waited too long.
  assert.equal(digestReady([{ createdMs: now - DIGEST_MAX_WAIT_MS }, { createdMs: now - 1_000 }], now), true);
});

test("the approval table has one row per market with its approve-by time", () => {
  const text = buildApprovalDigest([
    item(),
    item({ id: "a2", question: "Will Lakers beat Celtics?", stage: "review", closesAtMs: CLOSE + 2 * HOUR }),
  ]);
  assert.match(text, /2 new markets need your action/);
  assert.match(text, /<table/);
  assert.match(text, /Approve before/);
  // 13:00 close minus 3 hours.
  assert.match(text, /Sat 22 10:00/);
  assert.match(text, /Sat 22 12:00/);
  assert.match(text, /Review/);
  assert.match(text, /Approve /);
  assert.match(text, /at least 3 hours/);
});

test("the approval table says 'market needs' for a single market", () => {
  assert.match(buildApprovalDigest([item()]), /1 new market needs your action/);
});

test("question text cannot break the Telegram markup", () => {
  const text = buildApprovalDigest([item({ question: "<b>Will A & B win?</b>" })]);
  assert.ok(!text.includes("<b>Will"));
  assert.match(text, /&lt;b&gt;Will A &amp; B/);
});

test("the approval reminder names the deadline", () => {
  const text = buildApprovalReminder([item()]);
  assert.match(text, /still waiting/);
  assert.match(text, /under an hour away/);
  assert.match(text, /Sat 22 10:00/);
});

test("the vote table shows outcome, value against target, source and the vote-by time", () => {
  const text = buildVoteDigest([
    {
      marketId: "12",
      question: "Will the US 10-year yield be above 5.15 percent?",
      outcome: "YES",
      observedValue: 5.17,
      targetValue: 5.15,
      comparison: "ABOVE",
      provider: "fred",
      voteByMs: voteByMs(CLOSE, 3 * HOUR),
    },
    {
      marketId: "13",
      question: "Will total points exceed 224.5?",
      outcome: "NO",
      observedValue: 210,
      targetValue: 224.5,
      comparison: "AT_LEAST",
      provider: "api-nba",
      voteByMs: voteByMs(CLOSE, 3 * HOUR),
    },
  ]);
  assert.match(text, /2 markets need your vote/);
  assert.match(text, /#12/);
  // ">" is escaped, because Telegram reads it as markup.
  assert.match(text, /5\.17 &gt; 5\.15/);
  assert.match(text, /210 ≥ 224\.5/);
  // Close 13:00 Lagos + 3 hours - 15 minutes = 15:45.
  assert.match(text, /Sat 22 15:45/);
  assert.match(text, /Sources: fred, api-nba\./);
  assert.match(text, /three matching votes from the five configured Verify validators/);
});

test("the validator vote alert identifies the exact chain and manager deployment", () => {
  const text = buildVoteDigest([{
    marketId: "147",
    chainId: 42421,
    managerAddress: "0x123456789012345678901234567890123456abcd",
    question: "Will the Cedi supply grow?",
    outcome: "YES",
    observedValue: 268824,
    targetValue: 268443,
    comparison: "ABOVE",
    provider: "coingecko",
    voteByMs: CLOSE,
  }]);
  assert.match(text, /Target deployment: Chain ID 42421 · manager 0x12345678…56abcd/);
  assert.match(text, /#147/);
});

test("validators are told the vote rule of their network", () => {
  assert.equal(votesRule("mainnet"), "Every market needs three matching votes from the five configured Verify validators.");
  assert.equal(votesRule("testnet"), "Every market needs three matching votes from the five configured Verify validators.");
});

test("the vote reminder lists the markets still waiting", () => {
  const text = buildVoteReminder([{ marketId: "12", question: "Will it rain?", voteByMs: CLOSE }]);
  assert.match(text, /1 market still needs votes/);
  assert.match(text, /#12/);
});

test("the lifecycle tables name the markets and results", () => {
  assert.match(buildPublishedDigest([{ marketId: "5", question: "Q?", closesAtMs: CLOSE }]), /1 market is live/);
  assert.match(buildFinalizedDigest([{ marketId: "5", question: "Q?", outcome: "YES" }, { marketId: "6", question: "R?", outcome: "NO" }]), /2 markets finalized/);
  assert.match(buildRefundableDigest([{ marketId: "5", question: "Q?" }]), /1 market is now refundable/);
  assert.match(buildExpiredDigest([{ question: "Q?" }, { question: "R?" }]), /2 approved markets were not published/);
});

test("a table message stays well inside Telegram's length limit with a full group of rows", () => {
  const items = Array.from({ length: DIGEST_ROWS_PER_MESSAGE }, (_, index) => item({ id: String(index), question: "Will the Golden State Warriors beat the Boston Celtics tonight?" }));
  assert.ok(buildApprovalDigest(items).length < 3000);
});

test("a table becomes a real HTML table for rich messages and the monospace grid for plain ones", () => {
  const text = buildFinalizedDigest([{ marketId: "7", question: "Will A < B & C cost $5?", outcome: "YES" }]);
  const rich = richHtml(text);
  assert.match(rich, /<table border="1">/);
  assert.doesNotMatch(rich, /data-w/);
  assert.doesNotMatch(rich, /\$/);
  assert.match(rich, /&#36;5/);
  assert.match(rich, /<p><b>/);
  const plain = plainHtml(text);
  assert.match(plain, /<pre>\+/);
  assert.doesNotMatch(plain, /<table/);
  assert.match(plain, /A &lt; B &amp; C cost \$5\?/);
});

test("dispute digest tags validators with the 7-day deadline", async () => {
  const { buildDisputeDigest, setMentionGroups } = await import("./botDigests.js");
  setMentionGroups({ owners: [], creators: [], validators: [{ name: "Val", id: 1 }] });
  const text = buildDisputeDigest([{ marketId: "4", question: "Q?", decideByMs: Date.UTC(2026, 10, 25, 12) }]);
  assert.match(text, /1 result was disputed/);
  assert.match(text, /#4/);
  assert.match(text, /Three matching votes out of five must agree/);
  assert.match(text, /Validators: <a href="tg:\/\/user\?id=1">Val<\/a>/);
  setMentionGroups(undefined);
});

test("low gas message tags the owner and names the wallet", async () => {
  const { buildLowGasMessage, setMentionGroups } = await import("./botDigests.js");
  setMentionGroups({ owners: [{ name: "Boss", id: 2 }], creators: [], validators: [] });
  const text = buildLowGasMessage("0.1", "RWA", "0xabc");
  assert.match(text, /low on gas: 0\.1 RWA/);
  assert.match(text, /0xabc/);
  assert.match(text, /Owner: <a href="tg:\/\/user\?id=2">Boss<\/a>/);
  setMentionGroups(undefined);
});

test("an on-chain result is compared with the evidence", () => {
  assert.equal(onchainResultMismatch(1, "YES"), null);
  assert.equal(onchainResultMismatch(2, "NO"), null);
  assert.equal(onchainResultMismatch(1, "NO"), "YES");
  assert.equal(onchainResultMismatch(2, "YES"), "NO");
  assert.equal(onchainResultMismatch(3, "YES"), "INVALID");
  assert.equal(onchainResultMismatch(0, "YES"), null);
});

test("the result-mismatch alert names both outcomes and the dispute deadline", () => {
  const text = buildResultMismatchDigest([{ marketId: "7", question: "Will BTC trade above 100000 USD?", onchainOutcome: "YES", evidenceOutcome: "NO", disputeByMs: CLOSE }]);
  assert.match(text, /1 on-chain result disagrees with the evidence/);
  assert.match(text, /#7/);
  assert.match(text, /YES/);
  assert.match(text, /NO/);
  assert.match(text, /dispute it before the time shown/);
});

test("validator-decided markets are announced with the Review & vote place and the vote-by time", () => {
  const text = plainHtml(buildDecideDigest([
    { marketId: "54", question: "Will Arsenal beat Chelsea on 7 December 2026?", voteByMs: CLOSE },
    { marketId: "55", question: "Will the central bank cut rates?", voteByMs: CLOSE + HOUR },
  ]));
  assert.match(text, /2 markets need your decision/);
  assert.match(text, /Review &amp; vote/);
  assert.match(text, /#54/);
  assert.match(text, new RegExp(formatShortLagos(CLOSE).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
