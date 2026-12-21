/**
 * Why a market was refunded, for the bell and Telegram alerts (owner's request, 21 Dec 2026). Kept free of imports so
 * it can be tested on its own. The reasons follow the Markets contract (V7):
 *
 * - closeMarket voids a market without stakes on both sides, or with a side under the minimum (REFUNDABLE, no Verify
 *   question): "one_sided".
 * - Verify ends a question INVALID when the validators split, miss the 48-hour voting deadline, or vote INVALID
 *   (neither YES nor NO can be confirmed); finalizeMarket then settles the market INVALID: "invalid".
 * - The owner cancels a market before it closes (CANCELLED): "cancelled".
 * - refundTimedOutMarket makes a market REFUNDABLE when Verify has no final result 30 days after it closed (it has a
 *   Verify question): "timed_out". Older managers without Verify reach REFUNDABLE through their own timeouts, with
 *   stakes on both sides, which reads the same way.
 */
export type RefundReason = "one_sided" | "invalid" | "cancelled" | "timed_out";

export const REFUND_REASON_TEXT: Record<RefundReason, string> = {
  one_sided: "The market didn't get enough predictions on both sides, so there was nobody to win from.",
  invalid: "The validators couldn't confirm a YES or NO result.",
  cancelled: "The market was cancelled before it closed.",
  timed_out: "No final result came within 30 days of the market closing.",
};

const STATUS = { SETTLED: 3, REFUNDABLE: 4, CANCELLED: 5 } as const;
const OUTCOME_INVALID = 3;

export type RefundMarketState = {
  status: number;
  outcome: number;
  totalYes: bigint;
  totalNo: bigint;
  /** The market's minimum stake per side, or null when it can't be read (older managers). */
  minimumPerSide: bigint | null;
  /** The market's Verify question id (0 when it was voided at close), or null when it can't be read (older managers). */
  questionId: bigint | null;
};

/** Pure: why a market's stakes were refunded, or null when the market isn't refunded. */
export function refundReason(market: RefundMarketState): RefundReason | null {
  if (market.status === STATUS.CANCELLED) return "cancelled";
  if (market.status === STATUS.SETTLED) return market.outcome === OUTCOME_INVALID ? "invalid" : null;
  if (market.status !== STATUS.REFUNDABLE) return null;
  if (market.questionId !== null) return market.questionId > 0n ? "timed_out" : "one_sided";
  if (market.totalYes === 0n || market.totalNo === 0n) return "one_sided";
  if (market.minimumPerSide !== null && (market.totalYes < market.minimumPerSide || market.totalNo < market.minimumPerSide)) return "one_sided";
  return "timed_out";
}
