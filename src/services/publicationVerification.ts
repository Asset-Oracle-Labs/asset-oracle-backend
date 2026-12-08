import { NETWORK } from "../config/network.js";

/**
 * Challenge period every newly published market uses: 3 hours (the contract allows 1 hour to 7 days).
 * It is both the validators' voting window after close and the dispute window after a result.
 */
export const REQUIRED_CHALLENGE_PERIOD_SECONDS = 10800;
/**
 * Sports markets get 4 hours: a match result is only known about two hours after kickoff, so 3 hours
 * after close left validators 30 to 45 minutes to vote.
 */
export const SPORTS_CHALLENGE_PERIOD_SECONDS = 14400;
/**
 * NFL and tennis markets get 6 hours. An NFL game lasts about 3 hours 15 minutes (longer with overtime); a tennis
 * match can run 3 to 5 hours and often starts after its estimated time. 4 hours after close would leave validators
 * almost no time. Late deadlines still move to 11:00 Lagos under the night rule.
 */
export const LONG_SPORTS_CHALLENGE_PERIOD_SECONDS = 21600;
/**
 * FRED markets (official announcements such as Fed rate decisions and GDP) get 24 hours. FRED files a figure under the
 * day it applies to and can publish it up to a day late: a new Fed rate is filed under the day it takes effect, the
 * day after the decision. A 3-hour window would end before the bot could read it.
 */
export const FRED_CHALLENGE_PERIOD_SECONDS = 86400;
/**
 * Sources with the 24-hour window: FRED, validator-decided official announcements ("official-release"), whose
 * publishers (statistics offices, central banks) release at a time of day that is often not announced in advance, and
 * Open-Meteo weather markets, which are about a whole day and can only be read after it ends.
 */
const FRED_SOURCES = new Set(["fred", "official-release", "open-meteo", "usgs", "nasa-firms", "wikipedia", "afriflux"]);

export function isFredSource(sourceId: string | null | undefined): boolean {
  return FRED_SOURCES.has(String(sourceId ?? "").trim().toLowerCase());
}

const SPORTS_SOURCES = new Set(["football-data", "api-nba", "api-football", "api-american-football", "livetennisapi"]);
const LONG_SPORTS_SOURCES = new Set(["api-american-football", "livetennisapi"]);

export function isSportsSource(sourceId: string | null | undefined): boolean {
  return SPORTS_SOURCES.has(String(sourceId ?? "").trim().toLowerCase());
}

export function isLongSportsSource(sourceId: string | null | undefined): boolean {
  return LONG_SPORTS_SOURCES.has(String(sourceId ?? "").trim().toLowerCase());
}

/**
 * Night rule: validators are not expected to vote at night (Lagos time, UTC+1, no daylight saving). When a market's
 * normal voting deadline would fall after 22:00 or before 11:00, it moves to 11:00 that morning, so validators can
 * vote after they wake up (from 09:00) instead of in the middle of the night. A deadline of exactly 22:00 stays.
 */
export const LAGOS_UTC_OFFSET_SECONDS = 3600;
export const NIGHT_STARTS_SECONDS = 22 * 3600;
export const MORNING_DEADLINE_SECONDS = 11 * 3600;
const DAY = 86_400;

function lagosSecondOfDay(utcSeconds: number): number {
  return (((utcSeconds + LAGOS_UTC_OFFSET_SECONDS) % DAY) + DAY) % DAY;
}

/** True when a voting deadline (UTC seconds) falls in the night hours. */
export function isNightDeadline(deadlineSeconds: number): boolean {
  const second = lagosSecondOfDay(deadlineSeconds);
  return second > NIGHT_STARTS_SECONDS || second < MORNING_DEADLINE_SECONDS;
}

/**
 * Challenge period a new market from this data source is published with. Without a close time: the normal period
 * (3 hours; sports 4 hours). With one: extended by the night rule so the deadline is 11:00 Lagos time.
 */
export function challengePeriodSecondsFor(sourceId: string | null | undefined, closeTimeSeconds?: number | bigint): number {
  const base = isFredSource(sourceId)
    ? FRED_CHALLENGE_PERIOD_SECONDS
    : isLongSportsSource(sourceId)
    ? LONG_SPORTS_CHALLENGE_PERIOD_SECONDS
    : isSportsSource(sourceId) ? SPORTS_CHALLENGE_PERIOD_SECONDS : REQUIRED_CHALLENGE_PERIOD_SECONDS;
  if (closeTimeSeconds === undefined) return base;
  const close = Number(closeTimeSeconds);
  if (!Number.isFinite(close)) return base;
  const deadline = close + base;
  if (!isNightDeadline(deadline)) return base;
  const second = lagosSecondOfDay(deadline);
  const morning = deadline - second + MORNING_DEADLINE_SECONDS + (second > NIGHT_STARTS_SECONDS ? DAY : 0);
  return morning - close;
}

/**
 * Longest period the night rule can give: a 24-hour FRED market whose deadline falls just after 22:00 Lagos waits until
 * 11:00 the next morning (just under 37 hours).
 */
export const LONGEST_CHALLENGE_PERIOD_SECONDS = 37 * 3600;

/** True for a period new markets may have: a normal one, the old 1-hour trial one, or a night-rule one. */
export function isAcceptedChallengePeriod(periodSeconds: number, closeTimeSeconds: number | bigint | null): boolean {
  if (periodSeconds === REQUIRED_CHALLENGE_PERIOD_SECONDS || periodSeconds === SPORTS_CHALLENGE_PERIOD_SECONDS ||
      periodSeconds === LONG_SPORTS_CHALLENGE_PERIOD_SECONDS || periodSeconds === FRED_CHALLENGE_PERIOD_SECONDS ||
      periodSeconds === LEGACY_CHALLENGE_PERIOD_SECONDS) return true;
  if (closeTimeSeconds === null || periodSeconds < REQUIRED_CHALLENGE_PERIOD_SECONDS || periodSeconds > LONGEST_CHALLENGE_PERIOD_SECONDS) return false;
  return lagosSecondOfDay(Number(closeTimeSeconds) + periodSeconds) === MORNING_DEADLINE_SECONDS;
}
/** Markets published during the short 1-hour trial stay valid and keep their own period on-chain. */
export const LEGACY_CHALLENGE_PERIOD_SECONDS = 3600;

export type PublicationEvidence = {
  expectedChainId: number;
  actualChainId: number;
  receiptStatus: "success" | "reverted";
  transactionTo: string | null;
  transactionFrom: string;
  managerAddress: string;
  authenticatedWallet: string;
  marketId: string;
  eventMarketId: string | null;
  expectedQuestion: string;
  eventQuestion: string | null;
  eventStablecoin: number | null;
  eventCloseTime: bigint | null;
  expectedCloseTime: bigint;
  marketChallengePeriod: number;
  eventCreator: string | null;
};

export function verifyPublicationEvidence(evidence: PublicationEvidence): string | null {
  if (!isAcceptedChallengePeriod(evidence.marketChallengePeriod, evidence.eventCloseTime ?? evidence.expectedCloseTime)) {
    return `On-chain market challenge period must be ${REQUIRED_CHALLENGE_PERIOD_SECONDS} seconds (sports ${SPORTS_CHALLENGE_PERIOD_SECONDS}, NFL and tennis ${LONG_SPORTS_CHALLENGE_PERIOD_SECONDS}, FRED ${FRED_CHALLENGE_PERIOD_SECONDS}), or end at 11:00 Lagos time under the night rule.`;
  }
  if (evidence.expectedChainId !== NETWORK.chainId || evidence.actualChainId !== NETWORK.chainId ||
      evidence.actualChainId !== evidence.expectedChainId) {
    return `Configured RPC does not report the expected ${NETWORK.label} chain ID.`;
  }
  if (evidence.receiptStatus !== "success") {
    return "The submitted transaction did not succeed on-chain.";
  }
  if (!evidence.transactionTo ||
      evidence.transactionTo.toLowerCase() !== evidence.managerAddress.toLowerCase()) {
    return "Transaction target does not match the configured market manager.";
  }
  if (evidence.transactionFrom.toLowerCase() !== evidence.authenticatedWallet.toLowerCase()) {
    return "Transaction sender does not match the authenticated market-creator wallet.";
  }
  if (
    evidence.eventMarketId !== evidence.marketId ||
    evidence.eventQuestion !== evidence.expectedQuestion ||
    evidence.eventStablecoin !== NETWORK.feeToken.stablecoinIndex ||
    evidence.eventCloseTime !== evidence.expectedCloseTime ||
    !evidence.eventCreator ||
    evidence.eventCreator.toLowerCase() !== evidence.authenticatedWallet.toLowerCase()
  ) {
    return "Receipt does not contain a matching MarketCreated event for this approved proposal and creator wallet.";
  }
  return null;
}
