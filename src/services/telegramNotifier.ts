import { database } from "../config/database.js";

const TELEGRAM_API = "https://api.telegram.org";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 3900;

/** Alerts are optional: without both settings nothing is sent and nothing is logged as an error. */
export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim() && process.env.TELEGRAM_CHAT_ID?.trim());
}

/**
 * Send one message to the configured Telegram group. Returns whether Telegram accepted it.
 * The bot token is part of the request address, so errors are logged without it.
 */
export async function sendTelegramMessage(text: string, options: { html?: boolean } = {}): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        // HTML messages are never cut, because that could break a tag; digests are built in small groups instead.
        text: options.html ? text : text.slice(0, MAX_MESSAGE_LENGTH),
        disable_web_page_preview: true,
        ...(options.html ? { parse_mode: "HTML" } : {}),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`Telegram did not accept the message (HTTP ${response.status}). Check the bot token, that the bot is in the group, and the chat ID.`);
      return false;
    }
    return true;
  } catch (error) {
    console.warn("Telegram message could not be sent:", error instanceof Error ? error.name : "unknown error");
    return false;
  } finally {
    clearTimeout(timer);
  }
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
export async function notifyOnce(key: string, text: string): Promise<void> {
  if (!telegramConfigured()) return;
  try {
    await ensureLogTable();
    const claimed = await database.query(
      "INSERT INTO notification_log (notification_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING notification_key",
      [key],
    );
    if (claimed.rows.length === 0) return;
    const sent = await sendTelegramMessage(text);
    if (!sent) await database.query("DELETE FROM notification_log WHERE notification_key = $1", [key]);
  } catch (error) {
    console.warn("Could not record or send an alert:", error instanceof Error ? error.message : "unknown error");
  }
}

/** Which of these keys have not been announced yet. Used to decide what goes into a digest. */
export async function unclaimedKeys(keys: string[]): Promise<Set<string>> {
  if (!telegramConfigured() || keys.length === 0) return new Set();
  try {
    await ensureLogTable();
    const result = await database.query<{ notification_key: string }>(
      "SELECT notification_key FROM notification_log WHERE notification_key = ANY($1::text[])",
      [keys],
    );
    const done = new Set(result.rows.map((row) => row.notification_key));
    return new Set(keys.filter((key) => !done.has(key)));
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
export async function notifyKeysOnce(keys: string[], htmlText: string): Promise<boolean> {
  if (!telegramConfigured() || keys.length === 0) return false;
  try {
    await ensureLogTable();
    const claimed = await database.query<{ notification_key: string }>(
      "INSERT INTO notification_log (notification_key) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING notification_key",
      [keys],
    );
    if (claimed.rows.length === 0) return false;
    const sent = await sendTelegramMessage(htmlText, { html: true });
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
