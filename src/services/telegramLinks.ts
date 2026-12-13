import { randomBytes } from "node:crypto";
import { getAddress } from "viem";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { botIdFromToken, linkCodeHash, parseBotCommand } from "./telegramCommands.js";
import { withNetworkLabel } from "./telegramNetworkLabel.js";

export { parseBotCommand };

/**
 * Personal Telegram alerts through the existing Asset Oracle bot.
 *
 * Linking: the website asks for a one-time code for a signed-in wallet and opens
 * t.me/<bot>?start=<code>. When the person taps Start, the bot receives "/start <code>" in a private
 * chat and the chat is linked to that wallet. /stop unlinks. No one types an ID.
 *
 * Only the bot token from the environment is used; it is never logged or returned.
 *
 * Testnet and mainnet can each have their own bot (13 Dec 2026). Every link and the update offset are kept per bot (the
 * bot's ID from its token), so after a service moves to a new bot the old bot's links stop counting (people see
 * Connect Telegram again instead of alerts that silently fail) and the new bot's messages are read from the start.
 */

const TELEGRAM_API = "https://api.telegram.org";
const REQUEST_TIMEOUT_MS = 15_000;
const CODE_MINUTES = 15;

function token(): string | null {
  return process.env.TELEGRAM_BOT_TOKEN?.trim() || null;
}

function currentBotId(): string | null {
  return botIdFromToken(token());
}

/**
 * Personal alerts read the bot's private messages, and only one service may read them. They are mainnet's by default:
 * off on testnet unless TELEGRAM_PERSONAL_ALERTS_ENABLED=true, which is safe only once testnet and mainnet have
 * separate bots. Group alerts are not affected.
 */
export function telegramAlertsAvailable(env: NodeJS.ProcessEnv = process.env, network: "testnet" | "mainnet" = NETWORK.name): boolean {
  if (!token()) return false;
  const setting = env.TELEGRAM_PERSONAL_ALERTS_ENABLED?.trim().toLowerCase();
  if (setting === "false") return false;
  return network === "mainnet" || setting === "true";
}

async function call<T>(method: string, body: Record<string, unknown>): Promise<{ ok: boolean; result?: T; status: number; description?: string }> {
  const botToken = token();
  if (!botToken) return { ok: false, status: 0 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${TELEGRAM_API}/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null) as { ok?: boolean; result?: T; description?: string } | null;
    return { ok: Boolean(data?.ok), result: data?.result, status: response.status, description: data?.description };
  } catch (error) {
    console.warn(`Telegram ${method} failed:`, error instanceof Error ? error.name : "unknown error");
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export async function initializeTelegramLinkStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS telegram_link_codes (
      -- Deep audit D12: the SHA-256 of the code (linkCodeHash), never the code itself.
      code TEXT PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL
    )
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS telegram_wallet_links (
      wallet_address TEXT PRIMARY KEY,
      chat_id BIGINT NOT NULL,
      linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query("CREATE INDEX IF NOT EXISTS telegram_wallet_links_chat_idx ON telegram_wallet_links (chat_id)");
  // Which bot each link belongs to. Links made before this column existed belong to the bot in use when it was added,
  // so deploy this before changing TELEGRAM_BOT_TOKEN.
  await database.query("ALTER TABLE telegram_wallet_links ADD COLUMN IF NOT EXISTS bot_id TEXT");
  const botId = currentBotId();
  if (botId) await database.query("UPDATE telegram_wallet_links SET bot_id = $1 WHERE bot_id IS NULL", [botId]);
  await database.query(`
    CREATE TABLE IF NOT EXISTS telegram_bot_state (
      state_key TEXT PRIMARY KEY,
      state_value TEXT NOT NULL
    )
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS telegram_personal_alerts (
      alert_key TEXT PRIMARY KEY,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

let botUsername: { token: string; username: string } | null = null;
/**
 * The username of the bot that owns TELEGRAM_BOT_TOKEN, asked from Telegram, so a TELEGRAM_BOT_USERNAME left over from
 * another bot can never send people to the wrong bot. TELEGRAM_BOT_USERNAME is used only if Telegram can't be asked.
 */
async function getBotUsername(): Promise<string | null> {
  const botToken = token();
  if (!botToken) return null;
  if (botUsername?.token === botToken) return botUsername.username;
  const configured = process.env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, "") || null;
  const me = await call<{ username?: string }>("getMe", {});
  const actual = me.ok && me.result?.username ? me.result.username : null;
  if (actual && configured && actual.toLowerCase() !== configured.toLowerCase()) {
    console.warn(`TELEGRAM_BOT_USERNAME is ${configured}, but the token belongs to ${actual}; using ${actual}.`);
  }
  const username = actual ?? configured;
  // Cache only an answer from Telegram, so a passing failure is asked again next time.
  if (actual) botUsername = { token: botToken, username: actual };
  return username;
}

/** A one-time code and the link that opens the bot with it. */
export async function createTelegramLink(walletInput: string): Promise<{ link: string; expiresAt: string } | null> {
  if (!telegramAlertsAvailable()) return null;
  const username = await getBotUsername();
  if (!username) return null;
  const wallet = getAddress(walletInput).toLowerCase();
  // 16 random bytes (128 bits), single use and short-lived.
  const code = randomBytes(16).toString("base64url");
  const expires = await database.query<{ expires_at: Date }>(
    `INSERT INTO telegram_link_codes (code, wallet_address, expires_at) VALUES ($1, $2, NOW() + INTERVAL '${CODE_MINUTES} minutes') RETURNING expires_at`,
    [linkCodeHash(code), wallet],
  );
  await database.query("DELETE FROM telegram_link_codes WHERE expires_at < NOW()");
  return { link: `https://t.me/${username}?start=${code}`, expiresAt: expires.rows[0].expires_at.toISOString() };
}

/** The bot reads Start/Stop every few seconds; it is "listening" if it did so in the last 2 minutes. */
const LISTENING_WINDOW_MS = 2 * 60_000;

export async function getTelegramLinkStatus(walletInput: string): Promise<{ available: boolean; linked: boolean; botListening: boolean }> {
  const wallet = getAddress(walletInput).toLowerCase();
  const [result, heartbeat] = await Promise.all([
    database.query("SELECT 1 FROM telegram_wallet_links WHERE wallet_address = $1 AND bot_id = $2", [wallet, currentBotId()]),
    database.query<{ state_value: string }>("SELECT state_value FROM telegram_bot_state WHERE state_key = 'last_poll_at'"),
  ]);
  const lastPoll = Date.parse(heartbeat.rows[0]?.state_value ?? "");
  return {
    available: telegramAlertsAvailable(),
    linked: (result.rowCount ?? 0) > 0,
    botListening: Number.isFinite(lastPoll) && Date.now() - lastPoll < LISTENING_WINDOW_MS,
  };
}

export async function unlinkTelegram(walletInput: string): Promise<void> {
  const wallet = getAddress(walletInput).toLowerCase();
  const removed = await database.query<{ chat_id: string }>("DELETE FROM telegram_wallet_links WHERE wallet_address = $1 RETURNING chat_id::text", [wallet]);
  const chatId = removed.rows[0]?.chat_id;
  if (chatId) await sendToChat(chatId, "🔕 Asset Oracle alerts are turned off for this wallet. You can turn them on again from the website.");
}

async function sendToChat(chatId: string | number, text: string): Promise<boolean> {
  const sent = await call("sendMessage", { chat_id: chatId, text: withNetworkLabel(text, true), parse_mode: "HTML", disable_web_page_preview: true });
  if (!sent.ok && sent.status === 403) {
    // The person blocked the bot: stop sending to that chat.
    await database.query("DELETE FROM telegram_wallet_links WHERE chat_id = $1", [chatId]).catch(() => undefined);
  }
  return sent.ok;
}

type Update = { update_id: number; message?: { chat?: { id: number; type?: string }; text?: string } };

const HELP_TEXT = "👋 This is the Asset Oracle bot. To get alerts about your predictions, open the website, go to Portfolio and tap <b>Connect Telegram</b>. Send /stop at any time to turn alerts off.";

/** Read new private messages sent to the bot and link or unlink wallets. Safe to run repeatedly. */
export async function processTelegramUpdates(): Promise<number> {
  if (!telegramAlertsAvailable()) return 0;
  // Each bot counts its messages from its own number, so the offset is kept per bot: another bot's offset could skip
  // every message the new bot receives.
  const offsetKey = `update_offset:${currentBotId() ?? "unknown"}`;
  const state = await database.query<{ state_value: string }>("SELECT state_value FROM telegram_bot_state WHERE state_key = $1", [offsetKey]);
  const offset = Number(state.rows[0]?.state_value ?? 0);
  // Only private messages: group messages are never read.
  const response = await call<Update[]>("getUpdates", { offset, timeout: 0, limit: 100, allowed_updates: ["message"] });
  if (!response.ok) {
    if (response.status === 409) console.warn("Telegram updates are going to a webhook, so Connect Telegram cannot work until it is removed.");
    else if (response.status === 401) console.warn("Telegram rejected the bot token, so Connect Telegram cannot work.");
    return 0;
  }
  // Heartbeat: lets the website tell whether the bot is reading Start messages right now.
  await database.query(
    "INSERT INTO telegram_bot_state (state_key, state_value) VALUES ('last_poll_at', $1) ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value",
    [new Date().toISOString()],
  );
  const updates = response.result ?? [];
  let handled = 0;
  for (const update of updates) {
    const chat = update.message?.chat;
    if (chat && chat.type === "private") {
      const command = parseBotCommand(update.message?.text);
      try {
        if (command?.kind === "link") {
          const claimed = await database.query<{ wallet_address: string }>(
            // Codes made before D12 were stored as they are; they expire within 15 minutes, so both forms are accepted.
            "DELETE FROM telegram_link_codes WHERE code = ANY($1::text[]) AND expires_at > NOW() RETURNING wallet_address",
            [[linkCodeHash(command.code), command.code]],
          );
          const wallet = claimed.rows[0]?.wallet_address;
          if (wallet) {
            await database.query(
              "INSERT INTO telegram_wallet_links (wallet_address, chat_id, bot_id) VALUES ($1, $2, $3) ON CONFLICT (wallet_address) DO UPDATE SET chat_id = EXCLUDED.chat_id, bot_id = EXCLUDED.bot_id, linked_at = NOW()",
              [wallet, chat.id, currentBotId()],
            );
            await sendToChat(chat.id, `✅ Connected. You'll get alerts here for wallet <code>${wallet.slice(0, 6)}…${wallet.slice(-4)}</code>: when your markets close, when results are in, and when you're paid or refunded. Send /stop to turn them off.`);
          } else {
            await sendToChat(chat.id, "That link has expired. Open the website again and tap <b>Connect Telegram</b> for a new one.");
          }
        } else if (command?.kind === "stop") {
          await database.query("DELETE FROM telegram_wallet_links WHERE chat_id = $1", [chat.id]);
          await sendToChat(chat.id, "🔕 Alerts are off. Tap <b>Connect Telegram</b> on the website to turn them on again.");
        } else if (command?.kind === "help") {
          await sendToChat(chat.id, HELP_TEXT);
        }
        handled++;
      } catch (error) {
        console.warn("Could not handle a Telegram message:", error instanceof Error ? error.message.slice(0, 120) : "unknown error");
      }
    }
  }
  if (updates.length > 0) {
    const next = String(updates[updates.length - 1].update_id + 1);
    await database.query(
      "INSERT INTO telegram_bot_state (state_key, state_value) VALUES ($1, $2) ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value",
      [offsetKey, next],
    );
  }
  return handled;
}

/** Linked chats for these wallets (lower-case addresses), on the bot in use now. */
export async function linkedChats(wallets: string[]): Promise<Map<string, string>> {
  if (wallets.length === 0) return new Map();
  const result = await database.query<{ wallet_address: string; chat_id: string }>(
    "SELECT wallet_address, chat_id::text FROM telegram_wallet_links WHERE wallet_address = ANY($1::text[]) AND bot_id = $2",
    [wallets.map((wallet) => wallet.toLowerCase()), currentBotId()],
  );
  return new Map(result.rows.map((row) => [row.wallet_address, row.chat_id]));
}

/** Send a personal alert at most once per key. Never throws. */
export async function sendPersonalAlertOnce(key: string, chatId: string, text: string): Promise<boolean> {
  try {
    const claimed = await database.query("INSERT INTO telegram_personal_alerts (alert_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING alert_key", [key]);
    if ((claimed.rowCount ?? 0) === 0) return false;
    const sent = await sendToChat(chatId, text);
    if (!sent) await database.query("DELETE FROM telegram_personal_alerts WHERE alert_key = $1", [key]);
    return sent;
  } catch (error) {
    console.warn("Could not send a personal alert:", error instanceof Error ? error.message.slice(0, 120) : "unknown error");
    return false;
  }
}
