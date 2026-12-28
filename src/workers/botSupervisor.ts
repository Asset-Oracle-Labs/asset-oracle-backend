// Must stay the first import: it sets the supervisor's database pool size before the pool is created.
import "./supervisorDatabaseLimits.js";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { BOT_JOBS, BOT_SETUP_PROBLEMS, TIMED_JOBS, boundaryHoldMs, intervalSeconds, jobEnvironment, lagosClock, nextRunDelayMs, runTimes, type BotJob, type TimedJob } from "./botSchedule.js";
import { NETWORK } from "../config/network.js";
import { botAutomationEnabled, botAutomationStatus } from "./automationSwitch.js";
import { JobHealth, healthMessage, stalledJobs, type JobOutcome } from "./jobHealth.js";
import { sendTelegramMessage } from "../services/telegramNotifier.js";
import { recordJobRun } from "../services/ownerHealth.js";
import { adminCard } from "../services/adminMessages.js";
import { botName } from "../config/botName.js";

/**
 * Always-on runner for the bot (for Fly.io, Render or any server). It starts each worker as its own process
 * on a fixed interval, exactly as GitHub Actions did, but on time and without installing or building each run.
 * A worker never overlaps itself, and the workers' own database locks still prevent double work.
 * Settings come from the environment (secrets on the host); nothing here reads or prints a secret.
 */
const BOT_NAME = botName(NETWORK.name);
function log(message: string): void {
  console.log(`${new Date().toISOString()} [${BOT_NAME}] ${message}`);
}

const health = new JobHealth();

/** Records a run's result and tells the Telegram group when a job keeps failing or works again. Never throws. */
const lastRecorded = new Map<string, { at: number; ok: boolean }>();
/** Successful runs are written at most every 5 minutes per job (the Telegram listener runs every 10 seconds). */
const RECORD_SUCCESS_EVERY_MS = 5 * 60_000;

async function report(job: string, outcome: JobOutcome, startedAt: Date, threshold?: number): Promise<void> {
  const previous = lastRecorded.get(job);
  if (!outcome.ok || !previous || !previous.ok || Date.now() - previous.at >= RECORD_SUCCESS_EVERY_MS) {
    lastRecorded.set(job, { at: Date.now(), ok: outcome.ok });
    await recordJobRun(job, startedAt, outcome.ok, outcome.ok ? undefined : outcome.reason);
  }
  const event = health.record(job, outcome, threshold);
  if (!event) return;
  log(healthMessage(NETWORK.name, job, event));
  // Only a failing job needs the owner; "works again" needs nobody, so it is not sent.
  if (event.kind !== "failing") return;
  try { await sendTelegramMessage(healthMessage(NETWORK.name, job, event), { html: true, audience: "admin" }); } catch { /* alerts must never stop the bot */ }
}

function runWorker(job: Pick<BotJob, "name" | "script" | "timeoutSeconds" | "env" | "chainEnv">): Promise<JobOutcome> {
  return new Promise((resolve) => {
    let timedOut = false;
    const startedAt = Date.now();
    const child = spawn(process.execPath, [job.script], {
      env: jobEnvironment(job, process.env),
      stdio: "inherit",
    });
    const timer = setTimeout(() => {
      timedOut = true;
      log(`${job.name} ran longer than ${job.timeoutSeconds}s and was stopped.`);
      child.kill("SIGTERM");
    }, job.timeoutSeconds * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      log(`${job.name} could not start: ${error.message}`);
      resolve({ ok: false, reason: "could not start" });
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      log(`${job.name} finished in ${seconds}s (${signal ? `signal ${signal}` : `exit code ${code}`}).`);
      // A run stopped because the bot itself is shutting down is not a failure.
      if (code === 0 || (stopping && !timedOut)) resolve({ ok: true });
      else resolve({ ok: false, reason: timedOut ? `stopped after ${job.timeoutSeconds}s` : signal ? `signal ${signal}` : `exit code ${code}` });
    });
  });
}

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    log(`Received ${signal}; finishing the current run and stopping.`);
  });
}

/** When each interval job last started a run, for the stall watchdog. */
const lastStart = new Map<string, number>();

/** True while a Quick Rounds run that started around a boundary is going (botSchedule.ts, boundaryHoldMs). */
let quickRoundsBusy = false;
const quickRoundsJob = BOT_JOBS.find((job) => job.wakeAfterBoundary);
/** Waits while a round is being settled, so the small server gives it the processor. Jobs other than Quick Rounds. */
async function holdForQuickRounds(job: Pick<BotJob, "name">): Promise<void> {
  if (!quickRoundsJob || job.name === quickRoundsJob.name) return;
  const every = quickRoundsJob.wakeAfterBoundary!.everySeconds;
  for (let hold = boundaryHoldMs(Date.now(), quickRoundsBusy, every); hold > 0 && !stopping; hold = boundaryHoldMs(Date.now(), quickRoundsBusy, every)) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, hold)));
  }
}

async function loop(job: BotJob): Promise<void> {
  const everyMs = intervalSeconds(job, process.env) * 1000;
  log(`${job.name} will run every ${everyMs / 1000}s.`);
  while (!stopping) {
    await holdForQuickRounds(job);
    if (stopping) break;
    const startedAt = Date.now();
    lastStart.set(job.name, startedAt);
    // A Quick Rounds run that starts in a boundary's hold window has the processor to itself until it ends.
    const boundaryRun = job === quickRoundsJob && boundaryHoldMs(startedAt, true, job.wakeAfterBoundary!.everySeconds) > 0;
    if (boundaryRun) quickRoundsBusy = true;
    let outcome: JobOutcome;
    try {
      outcome = await runWorker(job);
    } finally {
      if (boundaryRun) quickRoundsBusy = false;
    }
    await report(job.name, outcome, new Date(startedAt));
    // Quick Rounds is also woken just after each round ends (botSchedule.ts), so results are recorded within seconds.
    const wait = nextRunDelayMs(job, everyMs, startedAt, Date.now());
    // Sleep in short steps so a shutdown request is noticed quickly.
    for (let waited = 0; waited < wait && !stopping; waited += Math.min(1000, wait - waited)) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, wait - waited)));
    }
  }
}

/** Runs a timed job once at each of its Lagos times. Checks the clock every 15 seconds. */
async function timedLoop(job: TimedJob): Promise<void> {
  const times = runTimes(job, process.env);
  log(`${job.name} will run at ${times.join(", ")} (Lagos time).`);
  let lastSlot = "";
  while (!stopping) {
    const { day, minute } = lagosClock();
    const slot = `${day} ${minute}`;
    if (times.includes(minute) && slot !== lastSlot) {
      lastSlot = slot;
      await holdForQuickRounds(job);
      const startedAt = new Date();
      // The run's Lagos time goes to the worker, which uses it to pick that time's category.
      await report(job.name, await runWorker({ ...job, chainEnv: { GENERATOR_RUN_TIME: minute } }), startedAt, 1);
    }
    for (let waited = 0; waited < 15_000 && !stopping; waited += 1000) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

if (!process.env.DATABASE_URL?.trim()) {
  console.error("DATABASE_URL is not set; the bot cannot start.");
  process.exit(1);
}
log(`${BOT_NAME} started.`);
// Fly.io and similar hosts expect a web port. This page only says the bot is alive; it shows no data and no secrets.
// Inside the combined service (serverWithBot) the API owns the port, so the bot opens none.
if (process.env.BOT_EMBEDDED !== "true") {
  const port = Number(process.env.PORT) || 8080;
  createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("asset-oracle bot is running\n");
  }).listen(port, "0.0.0.0", () => log(`Health page listening on port ${port}.`));
}
// Master switch: when the bot is off, keep the health page up but run no jobs and send nothing.
log(botAutomationStatus(process.env, NETWORK.name));
if (!botAutomationEnabled(process.env, NETWORK.name)) {
  // Stay idle without exiting. A promise alone keeps nothing alive (Node exits with code 13 when no health page is
  // open, as inside the combined service), so an hourly timer holds the process open.
  setInterval(() => undefined, 3_600_000);
  await new Promise<never>(() => undefined);
}
// No "Bot started" message any more (owner, 13 Dec 2026): it came with every deploy and told the team nothing.
// A chain whose lifecycle settings are incomplete is left out instead of stopping the whole bot. Say so in the log,
// on Health (as a failed run of that chain's job) and once to the owner, so the missing chain is noticed.
for (const problem of BOT_SETUP_PROBLEMS) {
  log(`${problem.job} was not started: ${problem.reason}`);
  void recordJobRun(problem.job, new Date(), false, problem.reason).catch(() => undefined);
}
if (BOT_SETUP_PROBLEMS.length > 0) {
  void sendTelegramMessage(adminCard({
    icon: "⚠️", title: `${BOT_NAME}: ${BOT_SETUP_PROBLEMS.length === 1 ? "one chain is" : `${BOT_SETUP_PROBLEMS.length} chains are`} not running`,
    lines: [
      "Every other job is running. These chains' markets are not published or settled until their settings are fixed.",
      ...BOT_SETUP_PROBLEMS.map((problem) => `Chain ${problem.chainId}: ${problem.reason}`),
    ],
    action: "Fix EVM_CHAIN_AUTOMATION_KEYS_JSON or the chain's settings on the bot service, then redeploy it.",
  }), { html: true, audience: "admin" }).catch(() => undefined);
}
// Watchdog: every 5 minutes, warn (at most hourly per job) when a job has stopped starting runs.
const stallAlertedAt = new Map<string, number>();
setInterval(() => {
  const jobs = BOT_JOBS.map((job) => ({ name: job.name, everyMs: intervalSeconds(job, process.env) * 1000, timeoutMs: job.timeoutSeconds * 1000 }));
  for (const stalled of stalledJobs(jobs, lastStart, Date.now())) {
    if (Date.now() - (stallAlertedAt.get(stalled.name) ?? 0) < 3_600_000) continue;
    stallAlertedAt.set(stalled.name, Date.now());
    log(`${stalled.name} has not started a run for ${stalled.minutes} minutes.`);
    void sendTelegramMessage(adminCard({
      icon: "🛑", title: `${BOT_NAME}: the ${stalled.name} job has stopped`,
      facts: [["Job", stalled.name], ["Last run", `${stalled.minutes} minutes ago`]],
      action: `Restart the ${NETWORK.name} bot service on Render if it does not recover.`,
    }), { html: true, audience: "admin" }).catch(() => undefined);
  }
}, 300_000).unref();
// Stagger the start so the three workers do not all hit the database and providers at the same second.
const startOffsets = [0, 20_000, 40_000];
await Promise.all([
  ...BOT_JOBS.map(async (job, index) => {
    await new Promise((resolve) => setTimeout(resolve, startOffsets[index] ?? 0));
    await loop(job);
  }),
  ...TIMED_JOBS.map((job) => timedLoop(job)),
]);
log(`${BOT_NAME} stopped.`);
