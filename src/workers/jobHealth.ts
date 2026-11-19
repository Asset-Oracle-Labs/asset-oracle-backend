/**
 * Tells the group on Telegram when a bot job keeps failing, and again when it works again. One failure is often
 * a passing provider or network hiccup, so an interval job alerts only after FAILURES_BEFORE_ALERT failures in a
 * row; a daily (timed) job alerts on its first failure, because it will not run again for a while.
 */
export const FAILURES_BEFORE_ALERT = 3;

export type JobOutcome = { ok: true } | { ok: false; reason: string };
export type HealthEvent = { kind: "failing"; failures: number; reason: string } | { kind: "recovered"; failures: number } | null;

export class JobHealth {
  private failures = new Map<string, number>();
  private alerted = new Set<string>();

  record(job: string, outcome: JobOutcome, threshold = FAILURES_BEFORE_ALERT): HealthEvent {
    if (outcome.ok) {
      const failures = this.failures.get(job) ?? 0;
      this.failures.delete(job);
      if (this.alerted.delete(job)) return { kind: "recovered", failures };
      return null;
    }
    const failures = (this.failures.get(job) ?? 0) + 1;
    this.failures.set(job, failures);
    if (failures >= threshold && !this.alerted.has(job)) {
      this.alerted.add(job);
      return { kind: "failing", failures, reason: outcome.reason };
    }
    return null;
  }
}

export function healthMessage(network: string, job: string, event: Exclude<HealthEvent, null>): string {
  return event.kind === "failing"
    ? `⚠️ Bot (${network}): the ${job} job failed ${event.failures} ${event.failures === 1 ? "time" : "times in a row"} (last: ${event.reason}). Check the bot's logs on Render. You will get a message when it works again.`
    : `✅ Bot (${network}): the ${job} job works again after ${event.failures} failed ${event.failures === 1 ? "run" : "runs"}.`;
}
