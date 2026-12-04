import { adminCard } from "./adminMessages.js";
const COMPARISON_WORDS: Record<string, string> = {
  ABOVE: "above",
  AT_LEAST: "at least",
  BELOW: "below",
  EQUALS: "equal to",
};

/** Times are shown in Lagos time, which is what the team works in. */
export function formatLagosTime(ms: number): string {
  const text = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
  return `${text} (Lagos time)`;
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 }).format(value);
}

export function outcomeLabel(outcome: number): string {
  return outcome === 1 ? "YES" : outcome === 2 ? "NO" : outcome === 3 ? "INVALID" : "unknown";
}

/** A market's API recommendation is ready and validators need to vote. */
export function buildRecommendationMessage(input: {
  marketId: string;
  question: string;
  outcome: string;
  provider: string;
  observedValue: number;
  targetValue: number;
  comparison: string;
  deadlineMs: number;
}): string {
  const rule = COMPARISON_WORDS[input.comparison] ?? input.comparison.toLowerCase();
  return [
    `🗳️ Vote needed: Market #${input.marketId}`,
    input.question,
    "",
    `API recommendation: ${input.outcome}`,
    `Observed value ${formatNumber(input.observedValue)} (the question is true if the value is ${rule} ${formatNumber(input.targetValue)}). Source: ${input.provider}.`,
    "",
    `Please review the evidence and vote before ${formatLagosTime(input.deadlineMs)}.`,
    "If two validators do not agree by then, the market becomes refundable.",
  ].join("\n");
}

/** One hour left for validators to reach consensus. */
export function buildReminderMessage(input: { marketId: string; question: string; deadlineMs: number }): string {
  return [
    `⏰ One hour left to vote: Market #${input.marketId}`,
    input.question,
    "",
    `Vote before ${formatLagosTime(input.deadlineMs)} (automated markets need one validator, manual markets two that agree), otherwise the market becomes refundable.`,
  ].join("\n");
}

/** Validators did not reach consensus in time. */
export function buildRefundableMessage(input: { marketId: string; question: string }): string {
  return [
    `⚠️ Market #${input.marketId} is now refundable`,
    input.question,
    "",
    "Validators did not reach consensus in time. Participants can claim their stakes back.",
  ].join("\n");
}

/** The market was finalized and payouts are starting. */
export function buildFinalizedMessage(input: { marketId: string; question: string; outcome: number }): string {
  return [
    `✅ Market #${input.marketId} finalized: ${outcomeLabel(input.outcome)}`,
    input.question,
    "",
    "Payouts are being processed automatically.",
  ].join("\n");
}

/** A market was published and is open for staking. */
export function buildPublishedMessage(input: { marketId: string; question: string; closesAtMs: number }): string {
  return [
    `📈 Market #${input.marketId} is live`,
    input.question,
    "",
    `Staking closes ${formatLagosTime(input.closesAtMs)}.`,
  ].join("\n");
}

/** One or more approved markets could not be published. */
export function buildPublicationFailureMessage(count: number, reasons: Array<[string, number]> = []): string {
  return adminCard({
    icon: "🚨", title: `${count} approved market${count === 1 ? "" : "s"} could not be published.`,
    lines: ["Other markets are unaffected."],
    table: reasons.length > 0 ? {
      columns: [{ header: "Times", width: 5 }, { header: "Reason", width: 34 }],
      rows: reasons.slice(0, 3).map(([reason, n]) => [`${n}×`, reason.slice(0, 160)]),
    } : undefined,
    action: "Check the bot service's logs on Render (search \"needs attention\").",
  });
}
