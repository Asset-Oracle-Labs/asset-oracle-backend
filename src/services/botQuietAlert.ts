import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { notifyOnce } from "./telegramNotifier.js";
import { adminCard } from "./adminMessages.js";
import { lagosClock } from "./channelPosts.js";
import { botName } from "../config/botName.js";

/**
 * Tells the owner when the bot has stopped working (owner, 20 Dec 2026: say plainly that the bot is down, not that
 * provider evidence could not be collected). It runs in the website backend, a separate service, because the bot's
 * own stall alarm stops with the bot.
 *
 * Every bot job writes to bot_job_runs at least every 5 minutes while the bot runs. When nothing has been written
 * for BOT_QUIET_MINUTES the bot counts as down, and the admin group is told once for that stop. A bot that has
 * written nothing for a day is taken to be switched off on purpose and is not reported.
 */
export const BOT_QUIET_MINUTES = 15;
const SWITCHED_OFF_AFTER_MS = 24 * 3_600_000;
const CHECK_EVERY_MS = 5 * 60_000;

type Db = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<{ last: Date | string | null }> }> };

/** Pure: whether the bot counts as down, given the newest time any of its jobs finished. */
export function botLooksDown(lastFinishedAt: Date | null, now: number): boolean {
  if (!lastFinishedAt) return false;
  const quietMs = now - lastFinishedAt.getTime();
  return quietMs >= BOT_QUIET_MINUTES * 60_000 && quietMs < SWITCHED_OFF_AFTER_MS;
}

/** Pure: the message for the admin group. */
export function botDownMessage(network: string, lastFinishedAt: Date, now: number): string {
  const minutes = Math.floor((now - lastFinishedAt.getTime()) / 60_000);
  return adminCard({
    icon: "🛑",
    title: `${botName(network)} is not working`,
    lines: [
      "Nothing is being published, closed, settled or collected while it is down.",
      `It last did any work at ${lagosClock(lastFinishedAt.toISOString())} Lagos time, ${minutes} minutes ago.`,
    ],
    action: `Open the ${network} bot service on Render, check its Events and Logs, and restart it.`,
  });
}

/** Checks once; returns true when an alert went out. Never throws. */
export async function checkBotQuiet(db: Db = database, now = Date.now(), send = notifyOnce): Promise<boolean> {
  try {
    const exists = await db.query("SELECT to_regclass('bot_job_runs') AS last");
    if (!exists.rows[0]?.last) return false;
    const result = await db.query("SELECT MAX(last_finished_at) AS last FROM bot_job_runs WHERE network = $1", [NETWORK.name]);
    const raw = result.rows[0]?.last;
    const last = raw ? new Date(raw) : null;
    if (!last || !botLooksDown(last, now)) return false;
    // One alert per stop: the key is the moment the bot last worked.
    return await send(`bot-down:${NETWORK.name}:${last.toISOString()}`, botDownMessage(NETWORK.name, last, now), "admin");
  } catch (error) {
    console.warn("Bot check skipped:", error instanceof Error ? error.message : "Unknown error");
    return false;
  }
}

/** Starts the check in the website backend. BOT_DOWN_ALERT=off switches it off. */
export function startBotQuietWatch(env: NodeJS.ProcessEnv = process.env): void {
  if (env.BOT_DOWN_ALERT?.trim().toLowerCase() === "off") return;
  setInterval(() => { void checkBotQuiet(); }, CHECK_EVERY_MS).unref();
}
