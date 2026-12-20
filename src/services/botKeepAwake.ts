/**
 * Keeps a bot service on a free hosting plan awake (owner, 20 Dec 2026).
 *
 * Render puts a Free web service to sleep after 15 minutes with no inbound requests. The bot never gets any (it reads
 * Telegram by polling), so after the bot was split into its own service it stopped about 15 minutes after every start.
 * The website backend therefore opens the bot's public health page every 10 minutes, which counts as a visit.
 *
 * BOT_KEEPALIVE_URL is the bot service's public address (for example https://my-bot.onrender.com). Unset or empty
 * switches the ping off, so nothing changes on a network that does not set it. Only https addresses are used, and the
 * request carries nothing but a plain GET.
 */
export const KEEP_AWAKE_EVERY_MS = 10 * 60_000;
// A sleeping service takes about a minute to start, so the first request after a stop is allowed to be slow.
const REQUEST_TIMEOUT_MS = 90_000;

type Fetch = (url: string, init: { method: string; signal: AbortSignal; headers: Record<string, string> }) => Promise<{ status: number }>;

/** Pure: the address to open, or null when the ping is off or the setting is not a usable https address. */
export function keepAwakeUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.BOT_KEEPALIVE_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.toString();
}

/** Opens the bot's health page once. Returns the HTTP status, or null when the request failed. Never throws. */
export async function pingBot(url: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<number | null> {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "user-agent": "asset-oracle-backend keep-awake" },
    });
    if (response.status >= 400) console.warn(`Bot keep-awake: the bot's health page answered ${response.status}.`);
    return response.status;
  } catch (error) {
    console.warn("Bot keep-awake failed:", error instanceof Error ? error.message : "Unknown error");
    return null;
  }
}

/** Starts the ping in the website backend: once now (to wake a bot that is already asleep), then every 10 minutes. */
export function startBotKeepAwake(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.BOT_KEEPALIVE_URL?.trim();
  const url = keepAwakeUrl(env);
  if (!url) {
    if (raw) console.warn("BOT_KEEPALIVE_URL is not an https address; the bot keep-awake ping is off.");
    return false;
  }
  console.log(`Bot keep-awake: opening ${url} every ${KEEP_AWAKE_EVERY_MS / 60_000} minutes.`);
  void pingBot(url);
  setInterval(() => { void pingBot(url); }, KEEP_AWAKE_EVERY_MS).unref();
  return true;
}
