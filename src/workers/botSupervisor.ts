import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { BOT_JOBS, TIMED_JOBS, intervalSeconds, jobEnvironment, lagosClock, runTimes, type BotJob, type TimedJob } from "./botSchedule.js";

/**
 * Always-on runner for the bot (for Fly.io, Render or any server). It starts each worker as its own process
 * on a fixed interval, exactly as GitHub Actions did, but on time and without installing or building each run.
 * A worker never overlaps itself, and the workers' own database locks still prevent double work.
 * Settings come from the environment (secrets on the host); nothing here reads or prints a secret.
 */
function log(message: string): void {
  console.log(`${new Date().toISOString()} [bot] ${message}`);
}

function runWorker(job: Pick<BotJob, "name" | "script" | "timeoutSeconds" | "env">): Promise<void> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [job.script], {
      env: jobEnvironment(job, process.env),
      stdio: "inherit",
    });
    const timer = setTimeout(() => {
      log(`${job.name} ran longer than ${job.timeoutSeconds}s and was stopped.`);
      child.kill("SIGTERM");
    }, job.timeoutSeconds * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      log(`${job.name} could not start: ${error.message}`);
      resolve();
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      log(`${job.name} finished in ${seconds}s (${signal ? `signal ${signal}` : `exit code ${code}`}).`);
      resolve();
    });
  });
}

/**
 * BOT_SERIAL=true runs one worker at a time (used when the bot shares the backend's small
 * instance). Otherwise the jobs run side by side as before.
 */
const SERIAL = process.env.BOT_SERIAL === "true";
let queue: Promise<void> = Promise.resolve();
function runJob(job: Pick<BotJob, "name" | "script" | "timeoutSeconds" | "env">): Promise<void> {
  if (!SERIAL) return runWorker(job);
  const run = queue.then(() => runWorker(job));
  queue = run.catch(() => undefined);
  return run;
}

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    log(`Received ${signal}; finishing the current run and stopping.`);
  });
}

async function loop(job: BotJob): Promise<void> {
  const everyMs = intervalSeconds(job, process.env) * 1000;
  log(`${job.name} will run every ${everyMs / 1000}s.`);
  while (!stopping) {
    const startedAt = Date.now();
    await runJob(job);
    const wait = Math.max(1000, everyMs - (Date.now() - startedAt));
    // Sleep in short steps so a shutdown request is noticed quickly.
    for (let waited = 0; waited < wait && !stopping; waited += 1000) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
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
      await runJob(job);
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
log(`Bot started${SERIAL ? " (one job at a time)" : ""}.`);
// Fly.io and similar hosts expect a web port. This page only says the bot is alive; it shows no data and no secrets.
// When the bot runs inside the backend (BOT_EMBEDDED=true) the backend owns the port, so none is opened here.
if (process.env.BOT_EMBEDDED !== "true") {
  const port = Number(process.env.PORT) || 8080;
  createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("asset-oracle bot is running\n");
  }).listen(port, "0.0.0.0", () => log(`Health page listening on port ${port}.`));
}
// Stagger the start so the three workers do not all hit the database and providers at the same second.
const startOffsets = [0, 20_000, 40_000];
await Promise.all([
  ...BOT_JOBS.map(async (job, index) => {
    await new Promise((resolve) => setTimeout(resolve, startOffsets[index] ?? 0));
    await loop(job);
  }),
  ...TIMED_JOBS.map((job) => timedLoop(job)),
]);
log("Bot stopped.");
