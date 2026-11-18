import { spawn, type ChildProcess } from "node:child_process";

/**
 * One always-on free service instead of two.
 *
 * Render's free plan gives 750 hours a month for ALL free services together; one service awake all
 * month uses about 744. So instead of a separate bot service, the backend can run the bot itself
 * and keep itself awake:
 * - RUN_BOT_IN_API=true starts the bot (botSupervisor) next to the API, one job at a time so it
 *   fits the 512 MB instance, and restarts it if it ever stops.
 * - KEEP_AWAKE_URL=https://<this service>/api/health makes the service call its own public address
 *   every 10 minutes, so Render never puts it to sleep (Render sleeps a service after 15 minutes
 *   without visits). No outside pinger is needed.
 * Both are off unless set.
 */

const KEEP_AWAKE_MINUTES = 10;

export function startKeepAwake(env: NodeJS.ProcessEnv = process.env): void {
  const url = env.KEEP_AWAKE_URL?.trim();
  if (!url || !/^https:\/\//.test(url)) return;
  const ping = () => {
    fetch(url, { headers: { "user-agent": "asset-oracle-keep-awake" }, signal: AbortSignal.timeout(20_000) })
      .catch(() => undefined);
  };
  setInterval(ping, KEEP_AWAKE_MINUTES * 60_000).unref();
  console.log(`Keep-awake: calling ${new URL(url).host} every ${KEEP_AWAKE_MINUTES} minutes.`);
}

export function startEmbeddedBot(env: NodeJS.ProcessEnv = process.env): void {
  if (env.RUN_BOT_IN_API !== "true") return;
  let child: ChildProcess | null = null;
  let stopping = false;
  const start = () => {
    child = spawn(process.execPath, ["dist/workers/botSupervisor.js"], {
      env: { ...env, BOT_EMBEDDED: "true", BOT_SERIAL: env.BOT_SERIAL ?? "true" },
      stdio: "inherit",
    });
    child.on("exit", (code, signal) => {
      child = null;
      if (stopping) return;
      console.error(`The bot stopped (${signal ?? `exit code ${code}`}); restarting it in 30 seconds.`);
      setTimeout(start, 30_000).unref();
    });
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => { stopping = true; child?.kill("SIGTERM"); });
  }
  start();
  console.log("The bot runs inside this service (one job at a time).");
}
