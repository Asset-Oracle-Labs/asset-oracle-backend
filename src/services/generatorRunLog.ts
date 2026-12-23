import { database } from "../config/database.js";

/**
 * The generator's run log (owner, 23 Dec 2026): everything a generator run prints is also kept in the database for
 * 14 days, so the reason a market could not be made (a provider's error, an empty answer, a renamed protocol) can be
 * read without the host's log viewer. Secret values from the environment are blanked out before anything is saved.
 */

const MAX_LOG_CHARS = 200_000;
const KEEP_DAYS = 14;

/** Environment variables whose values must never be stored: keys, tokens, secrets, passwords and connection strings. */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PRIVATE|DATABASE_URL|_CA)$/i;

/** Pure: the text with every secret value from the environment (8 characters or more) replaced by [hidden]. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const secrets = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && typeof value === "string" && value.trim().length >= 8)
    .map(([, value]) => value!.trim())
    .sort((a, b) => b.length - a.length);
  let result = text;
  for (const secret of secrets) result = result.split(secret).join("[hidden]");
  // Keys passed in a web address (api_key=..., apikey=..., key=..., token=...) are hidden even when not in the environment.
  return result.replace(/([?&](?:api_?key|key|token|access_key)=)[^&\s"']+/gi, "$1[hidden]");
}

/** Pure: one log line from console arguments, the way Node prints them (objects as JSON). */
export function formatLogLine(level: string, args: unknown[], at: Date = new Date()): string {
  const text = args.map((arg) => {
    if (typeof arg === "string") return arg;
    if (arg instanceof Error) return arg.message;
    try { return JSON.stringify(arg); } catch { return String(arg); }
  }).join(" ");
  return `${at.toISOString().slice(11, 19)} ${level} ${text}`;
}

/** Copies everything printed with console.log, console.warn and console.error into a buffer, and still prints it. */
export function captureConsole(): { lines: string[]; stop: () => void } {
  const lines: string[] = [];
  let size = 0;
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ["log", "warn", "error"] as const) {
    console[level] = (...args: unknown[]) => {
      original[level](...args);
      if (size >= MAX_LOG_CHARS) return;
      const line = formatLogLine(level === "log" ? "info" : level, args);
      lines.push(line);
      size += line.length + 1;
    };
  }
  return { lines, stop: () => Object.assign(console, original) };
}

export async function saveGeneratorRunLog(entry: {
  network: string; startedAt: Date; runTime?: string; kind: string; lines: readonly string[];
}): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS generator_run_logs (
      id BIGSERIAL PRIMARY KEY,
      network TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL,
      run_time TEXT,
      kind TEXT NOT NULL,
      log TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query(`CREATE INDEX IF NOT EXISTS generator_run_logs_network_started_idx ON generator_run_logs (network, started_at DESC)`);
  const log = redactSecrets(entry.lines.join("\n"), process.env).slice(0, MAX_LOG_CHARS);
  await database.query(
    "INSERT INTO generator_run_logs (network, started_at, run_time, kind, log) VALUES ($1, $2, $3, $4, $5)",
    [entry.network, entry.startedAt.toISOString(), entry.runTime ?? null, entry.kind, log],
  );
  await database.query(`DELETE FROM generator_run_logs WHERE created_at < NOW() - INTERVAL '${KEEP_DAYS} days'`);
}
