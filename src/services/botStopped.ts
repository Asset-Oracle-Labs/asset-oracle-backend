/** When the bot counts as stopped, and the owner's alert for it. Pure, so it can be tested. */
import { adminCard } from "./adminMessages.js";

/** No finished run for this long means the bot has stopped. Lifecycle alone runs every minute. */
export const BOT_STOPPED_AFTER_MS = 30 * 60_000;

/** Minutes since the bot's last finished run when it counts as stopped, otherwise null. Pure. */
export function botStoppedMinutes(lastActivity: Date | null, now: number, stoppedAfterMs = BOT_STOPPED_AFTER_MS): number | null {
  // A network whose bot has never run (no rows yet) is not a stopped bot.
  if (!lastActivity) return null;
  const idleMs = now - lastActivity.getTime();
  return idleMs >= stoppedAfterMs ? Math.floor(idleMs / 60_000) : null;
}

/** The alert for a stopped bot. Pure. */
export function botStoppedMessage(network: string, lastActivity: Date, minutes: number): string {
  const lagos = new Date(lastActivity.getTime() + 3_600_000).toISOString().replace("T", " ").slice(0, 16);
  const hours = minutes >= 120 ? `${Math.floor(minutes / 60)} hours` : `${minutes} minutes`;
  return adminCard({
    icon: "🛑", title: `Bot (${network}) has stopped`,
    lines: ["No bot job has finished a run, so feeds, settling, Telegram alerts and Quick Rounds prices are not updating."],
    facts: [["Last run (Lagos)", lagos], ["Stopped for", hours]],
    action: "Open the bot service on Render: check it is not suspended, read the latest deploy and logs, then restart or redeploy it.",
  });
}
