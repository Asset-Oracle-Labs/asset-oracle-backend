import { strict as assert } from "node:assert";
import test from "node:test";
import {
  buildFinalizedMessage,
  buildPublicationFailureMessage,
  buildPublishedMessage,
  buildRecommendationMessage,
  buildReminderMessage,
  buildRefundableMessage,
  formatLagosTime,
  outcomeLabel,
} from "./notificationMessages.js";

// 23:30 UTC is 00:30 the next day in Lagos (UTC+1).
const deadline = Date.UTC(2026, 10, 15, 23, 30, 0);

test("shows times in Lagos time", () => {
  const text = formatLagosTime(deadline);
  assert.match(text, /00:30/);
  assert.match(text, /16 Nov/);
  assert.match(text, /Lagos time/);
});

test("a vote-needed message carries the question, recommendation, value and deadline", () => {
  const message = buildRecommendationMessage({
    marketId: "5",
    question: "Will BNB trade above 1000 USD at resolution?",
    outcome: "NO",
    provider: "coingecko",
    observedValue: 603.43,
    targetValue: 1000,
    comparison: "ABOVE",
    deadlineMs: deadline,
  });
  assert.match(message, /Market #5/);
  assert.match(message, /Will BNB trade above 1000 USD at resolution\?/);
  assert.match(message, /API recommendation: NO/);
  assert.match(message, /603\.43/);
  assert.match(message, /above 1,000/);
  assert.match(message, /00:30/);
  assert.match(message, /refundable/);
});

test("the reminder, refundable, finalized and published messages name the market", () => {
  assert.match(buildReminderMessage({ marketId: "6", question: "Q?", deadlineMs: deadline }), /One hour left.*#6/);
  assert.match(buildRefundableMessage({ marketId: "6", question: "Q?" }), /#6 is now refundable/);
  assert.match(buildFinalizedMessage({ marketId: "6", question: "Q?", outcome: 2 }), /#6 finalized: NO/);
  assert.match(buildPublishedMessage({ marketId: "7", question: "Q?", closesAtMs: deadline }), /#7 is live/);
});

test("outcome labels", () => {
  assert.equal(outcomeLabel(1), "YES");
  assert.equal(outcomeLabel(2), "NO");
  assert.equal(outcomeLabel(3), "INVALID");
  assert.equal(outcomeLabel(0), "unknown");
});

test("the publication-failure message handles one and several markets", () => {
  assert.match(buildPublicationFailureMessage(1), /1 approved market could not be published\./);
  assert.match(buildPublicationFailureMessage(3), /3 approved markets could not be published\./);
  const withReasons = buildPublicationFailureMessage(5, [["insufficient funds for gas <x>", 4], ["nonce too low", 1]]);
  assert.match(withReasons, /<td>4×<\/td><td>insufficient funds for gas &lt;x&gt;<\/td>/);
  assert.match(withReasons, /<td>1×<\/td><td>nonce too low<\/td>/);
  assert.match(withReasons, /Render/);
  assert.doesNotMatch(withReasons, /GitHub/);
});
