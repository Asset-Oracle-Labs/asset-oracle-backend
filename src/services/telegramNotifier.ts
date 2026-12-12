import { database } from "../config/database.js";
import { plainHtml, richHtml } from "./botDigests.js";
import { withNetworkLabel } from "./telegramNetworkLabel.js";

const TELEGRAM_API = "https://api.telegram.org";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 3900;

/**
 * Two groups, and only messages that need someone to act:
 *  - "validators": validators must vote or check something (vote tables, manual checks, reminders, disputes, Verify);
 *  - "admin": the owner must act (failures, stuck markets, approvals waiting, low gas).
 * Each group has its own chat (TELEGRAM_VALIDATORS_CHAT_ID, TELEGRAM_ADMIN_CHAT_ID). A group without its own setting
 * uses TELEGRAM_CHAT_ID, so a single-group setup keeps working. Purely informational messages are not sent at all.
 */
export type TelegramAudience = "validators" | "admin" | "social";

export function telegramChatId(audience: TelegramAudience, env: NodeJS.ProcessEnv = process.env): string | null {
  // Milestone 5: the social media team's group gets the daily posts only, and never falls back to another group.
  if (audience === "social") return env.TELEGRAM_SOCIAL_CHAT_ID?.trim() || null;
  const own = audience === "admin" ? env.TELEGRAM_ADMIN_CHAT_ID : env.TELEGRAM_VALIDATORS_CHAT_ID;
  return own?.trim() || env.TELEGRAM_CHAT_ID?.trim() || null;
}

/** Alerts are optional: without the bot token and a chat for the group, nothing is sent and nothing is logged as an error. */
export function telegramConfigured(audience: TelegramAudience): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim() && telegramChatId(audience));
}

/**
 * The log key for one message to one group. A key recorded before the groups were split (without a group prefix) also
 * counts as sent, so nothing already announced is announced again after the change.
 */
const groupKey = (audience: TelegramAudience, key: string) => `${audience}|${key}`;

async function callTelegram(method: string, body: Record<string, unknown>): Promise<number | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return response.ok ? 200 : response.status;
  } catch (error) {
    console.warn("Telegram message could not be sent:", error instanceof Error ? error.name : "unknown error");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send one message to the configured Telegram group. Returns whether Telegram accepted it.
 * The bot token is part of the request address, so errors are logged without it.
 * HTML messages with tables are tried as a rich message first (real bordered tables); if Telegram does not accept that,
 * the same message goes out as a normal message with each table drawn as a monospace grid. Set TELEGRAM_RICH_TABLES=off to skip the rich attempt.
 */
export async function sendTelegramMessage(message: string, options: { html?: boolean; audience: TelegramAudience }): Promise<boolean> {
  const chatId = telegramChatId(options.audience);
  const text = withNetworkLabel(message, Boolean(options.html));
  if (!process.env.TELEGRAM_BOT_TOKEN?.trim() || !chatId) return false;
  // Only messages with a table need the rich method; everything else goes straight out as a normal HTML message.
  if (options.html && text.includes("<table") && process.env.TELEGRAM_RICH_TABLES?.trim().toLowerCase() !== "off") {
    const rich = await callTelegram("sendRichMessage", { chat_id: chatId, rich_message: { html: richHtml(text) } });
    if (rich === 200) return true;
    console.warn(`Telegram did not accept the rich table${rich ? ` (HTTP ${rich})` : ""}; sending it as a plain table.`);
  }
  const status = await callTelegram("sendMessage", {
    chat_id: chatId,
    // HTML messages are never cut, because that could break a tag; digests are built in small groups instead.
    text: options.html ? plainHtml(text) : text.slice(0, MAX_MESSAGE_LENGTH),
    disable_web_page_preview: true,
    ...(options.html ? { parse_mode: "HTML" } : {}),
  });
  if (status === 200) return true;
  if (status) console.warn(`Telegram did not accept the message (HTTP ${status}). Check the bot token, that the bot is in the group, and the chat ID.`);
  return false;
}

let tableReady: Promise<void> | null = null;

function ensureLogTable(): Promise<void> {
  tableReady ??= database.query(
    `CREATE TABLE IF NOT EXISTS notification_log (
       notification_key TEXT PRIMARY KEY,
       sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
  ).then(() => undefined).catch((error) => {
    tableReady = null;
    throw error;
  });
  return tableReady;
}

/**
 * Send an alert at most once for this key, however many times a scheduled worker runs.
 * If Telegram is unreachable the key is released, so the next run tries again.
 * This never throws: a failed alert must not stop a worker from settling markets.
 */
/**
 * When something was first seen (stored in the notification log as "marker:<key>"), so an alert can wait until a
 * problem has lasted a while instead of firing on a hiccup the bot fixes on its next run. Returns the time in ms.
 */
export async function firstSeenMs(key: string, nowMs = Date.now()): Promise<number> {
  try {
    await ensureLogTable();
    await database.query("INSERT INTO notification_log (notification_key) VALUES ($1) ON CONFLICT DO NOTHING", [`marker:${key}`]);
    const row = await database.query<{ at: string }>("SELECT EXTRACT(EPOCH FROM sent_at) * 1000 AS at FROM notification_log WHERE notification_key = $1", [`marker:${key}`]);
    return Number(row.rows[0]?.at ?? nowMs);
  } catch {
    return nowMs;
  }
}

/** Forgets a first-seen marker (the problem is over). */
export async function clearFirstSeen(key: string): Promise<void> {
  await database.query("DELETE FROM notification_log WHERE notification_key = $1", [`marker:${key}`]).catch(() => undefined);
}

/**
 * Returns true when this alert has reached the group (now or on an earlier run), false when it could not be sent.
 */
export async function notifyOnce(key: string, text: string, audience: TelegramAudience): Promise<boolean> {
  if (!telegramConfigured(audience)) return false;
  try {
    await ensureLogTable();
    const legacy = await database.query("SELECT 1 FROM notification_log WHERE notification_key = $1", [key]);
    if (legacy.rows.length > 0) return true;
    const claimed = await database.query(
      "INSERT INTO notification_log (notification_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING notification_key",
      [groupKey(audience, key)],
    );
    if (claimed.rows.length === 0) return true;
    const sent = await sendTelegramMessage(text, { html: true, audience });
    if (!sent) await database.query("DELETE FROM notification_log WHERE notification_key = $1", [groupKey(audience, key)]);
    return sent;
  } catch (error) {
    console.warn("Could not record or send an alert:", error instanceof Error ? error.message : "unknown error");
    return false;
  }
}

/**
 * Records these keys as announced without sending anything, because another message already told the group about
 * them. A digest then skips them, and its later reminder still goes out. Never throws.
 */
export async function markAnnounced(keys: string[], audience: TelegramAudience): Promise<void> {
  if (!telegramConfigured(audience) || keys.length === 0) return;
  try {
    await ensureLogTable();
    await database.query(
      "INSERT INTO notification_log (notification_key) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING notification_key",
      [keys.map((key) => groupKey(audience, key))],
    );
  } catch (error) {
    console.warn("Could not record announced alerts:", error instanceof Error ? error.message : "unknown error");
  }
}

/** Which of these keys have not been announced yet. Used to decide what goes into a digest. */
export async function unclaimedKeys(keys: string[], audience: TelegramAudience): Promise<Set<string>> {
  if (!telegramConfigured(audience) || keys.length === 0) return new Set();
  try {
    await ensureLogTable();
    const result = await database.query<{ notification_key: string }>(
      "SELECT notification_key FROM notification_log WHERE notification_key = ANY($1::text[])",
      [[...keys, ...keys.map((key) => groupKey(audience, key))]],
    );
    const done = new Set(result.rows.map((row) => row.notification_key));
    return new Set(keys.filter((key) => !done.has(key) && !done.has(groupKey(audience, key))));
  } catch (error) {
    console.warn("Could not read the alert log:", error instanceof Error ? error.message : "unknown error");
    return new Set();
  }
}

/**
 * Send one digest (an HTML message) that covers several keys, at most once per key.
 * If Telegram is unreachable the keys are released, so the next run tries again.
 * This never throws: a failed alert must not stop a worker from settling markets.
 */
export async function notifyKeysOnce(keys: string[], htmlText: string, audience: TelegramAudience): Promise<boolean> {
  if (!telegramConfigured(audience) || keys.length === 0) return false;
  try {
    await ensureLogTable();
    const claimed = await database.query<{ notification_key: string }>(
      "INSERT INTO notification_log (notification_key) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING notification_key",
      [keys.map((key) => groupKey(audience, key))],
    );
    if (claimed.rows.length === 0) return false;
    const sent = await sendTelegramMessage(htmlText, { html: true, audience });
    if (!sent) {
      await database.query(
        "DELETE FROM notification_log WHERE notification_key = ANY($1::text[])",
        [claimed.rows.map((row) => row.notification_key)],
      );
    }
    return sent;
  } catch (error) {
    console.warn("Could not record or send a digest:", error instanceof Error ? error.message : "unknown error");
    return false;
  }
}

/**
 * The Telegram mini app is removed (owner, 6 Dec 2026): Telegram's developer terms only allow TON wallets and TON
 * assets inside mini apps, and Asset Oracle runs on Asset Chain. This puts the bot's menu button back to Telegram's
 * normal command menu. Plain bots (alerts, posts, links) are not covered by those terms and keep working.
 */
export async function resetMenuButton(): Promise<boolean> {
  return (await callTelegram("setChatMenuButton", { menu_button: { type: "default" } })) === 200;
}
