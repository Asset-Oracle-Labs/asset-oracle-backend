import { adminCard } from "../services/adminMessages.js";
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
    ? adminCard({
      icon: "⚠️", title: `Bot (${network}): the ${job} job is failing`,
      facts: [["Job", job], ["Failed", `${event.failures} ${event.failures === 1 ? "time" : "times in a row"}`], ["Last error", event.reason.slice(0, 160)]],
      lines: ["You will get a message when it works again."],
      action: "Check the bot's logs on Render.",
    })
    : adminCard({
      icon: "✅", title: `Bot (${network}): the ${job} job works again`,
      lines: [`It recovered after ${event.failures} failed ${event.failures === 1 ? "run" : "runs"}. Nothing to do.`],
    });
}

/**
 * Pure: interval jobs that have not started a run for much longer than they should (three intervals, or one interval
 * plus the run's time limit, whichever is longer, plus two minutes). Each is reported with the minutes since its last start.
 */
export function stalledJobs(
  jobs: ReadonlyArray<{ name: string; everyMs: number; timeoutMs: number }>,
  lastStart: ReadonlyMap<string, number>,
  now: number,
): Array<{ name: string; minutes: number }> {
  const out: Array<{ name: string; minutes: number }> = [];
  for (const job of jobs) {
    const last = lastStart.get(job.name);
    if (last === undefined) continue;
    const allowed = Math.max(3 * job.everyMs, job.everyMs + job.timeoutMs) + 120_000;
    if (now - last > allowed) out.push({ name: job.name, minutes: Math.floor((now - last) / 60_000) });
  }
  return out;
}

/** Pure: whether to announce a bot (re)start. Mainnet by default; BOT_RESTART_ALERTS=true/false overrides. */
export function restartAlertsOn(env: NodeJS.ProcessEnv, network: string): boolean {
  const setting = env.BOT_RESTART_ALERTS?.trim().toLowerCase();
  if (setting === "true") return true;
  if (setting === "false") return false;
  return network === "mainnet";
}
