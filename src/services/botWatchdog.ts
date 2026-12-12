/**
 * Watches the bot from the API service. The bot runs as its own service, and its in-process watchdog cannot warn
 * anyone when that whole service stops (crash, failed deploy, suspended). The API sees the bot's runs in
 * bot_job_runs, so it warns the owner's Telegram group once when no job has finished a run for a while.
 */
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { botStoppedMessage, botStoppedMinutes } from "./botStopped.js";
import { notifyOnce } from "./telegramNotifier.js";

const CHECK_EVERY_MS = 10 * 60_000;

async function checkBot(now = Date.now()): Promise<void> {
  try {
    const result = await database.query<{ last: Date | null }>(
      "SELECT MAX(last_finished_at) AS last FROM bot_job_runs WHERE network = $1",
      [NETWORK.name],
    );
    const last = result.rows[0]?.last ? new Date(result.rows[0].last) : null;
    const minutes = botStoppedMinutes(last, now);
    if (!last || minutes === null) return;
    // One alert per stop: the key holds the time of the last run, so a later stop gets its own alert.
    await notifyOnce(`bot-stopped:${NETWORK.name}:${last.toISOString()}`, botStoppedMessage(NETWORK.name, last, minutes), "admin");
  } catch (error) {
    // The table may not exist yet on a new database; the watchdog must never affect the API.
    console.warn("Bot watchdog check failed:", error instanceof Error ? error.message : "unknown error");
  }
}

/** Starts the check every 10 minutes. BOT_WATCHDOG=off turns it off. */
export function startBotWatchdog(env: NodeJS.ProcessEnv = process.env): void {
  if (env.BOT_WATCHDOG?.trim().toLowerCase() === "off") return;
  setTimeout(() => { void checkBot(); }, 2 * 60_000).unref();
  setInterval(() => { void checkBot(); }, CHECK_EVERY_MS).unref();
}
