import { challengePeriodSecondsFor } from "../services/publicationVerification.js";

/** Validators vote for this long after a market closes (3 hours; sports 4 hours, see validatorWindowMs). */
export const VALIDATOR_WINDOW_MS = 3 * 60 * 60 * 1000;
/** Longest voting window of any market. */
const LONGEST_VALIDATOR_WINDOW_MS = 4 * 60 * 60 * 1000;

/** Voting window of a market from this data source. */
export function validatorWindowMs(sourceId: string | null | undefined): number {
  return challengePeriodSecondsFor(sourceId) * 1000;
}
/** After the vote deadline the bot stops trying, so old markets never crowd out new ones. */
export const RESOLUTION_GRACE_AFTER_VOTE_MS = 24 * 60 * 60 * 1000;
/** If the provider still has no usable result this long after the market's time, validators are told to check by hand. */
export const DEFAULT_MANUAL_ALERT_MINUTES = 30;

/** A market is worth a provider call until a day after its vote deadline. */
export function isResolutionStillUseful(closesAtMs: number, now = Date.now()): boolean {
  if (!Number.isFinite(closesAtMs)) return false;
  return now <= closesAtMs + LONGEST_VALIDATOR_WINDOW_MS + RESOLUTION_GRACE_AFTER_VOTE_MS;
}

export function manualAlertDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.MARKET_RESOLUTION_MANUAL_ALERT_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_MANUAL_ALERT_MINUTES) * 60_000;
}

/** True when the provider has failed for long enough that validators should start researching by hand. */
export function shouldAskForManualCheck(resolvesAtMs: number, now = Date.now(), env: NodeJS.ProcessEnv = process.env): boolean {
  return Number.isFinite(resolvesAtMs) && now - resolvesAtMs >= manualAlertDelayMs(env);
}
