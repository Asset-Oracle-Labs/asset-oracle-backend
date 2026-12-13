import { NETWORK } from "../config/network.js";

/**
 * A Telegram message with link buttons under it: the text (Telegram HTML) and rows of buttons, each opening a page
 * on the website. Pure, so the wording and the buttons can be tested without Telegram.
 */
export type TelegramButton = { text: string; url: string };
export type TelegramPost = { text: string; buttons?: TelegramButton[][] };

/** The public website (PUBLIC_SITE_URL, else the first allowed site origin), without a trailing slash. */
export function publicSiteUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.PUBLIC_SITE_URL?.trim() || NETWORK.corsOrigins[0] || "").replace(/\/$/, "");
}

/** A link on the website, or null when there is no usable website address (Telegram refuses a button with a bad link). */
export function siteLink(site: string, path: string): string | null {
  if (!/^https?:\/\/[^\s/]+\.[^\s/]+/.test(site) || /^https?:\/\/(localhost|127\.|0\.0\.0\.0)/.test(site)) return null;
  return `${site.replace(/\/$/, "")}${path}`;
}

/** A button, or null when its link can't be made. */
export function button(text: string, site: string, path: string): TelegramButton | null {
  const url = siteLink(site, path);
  return url ? { text, url } : null;
}

/** Rows of buttons with the missing ones (and then empty rows) left out. */
export function buttonRows(...rows: Array<Array<TelegramButton | null>>): TelegramButton[][] {
  return rows.map((row) => row.filter((item): item is TelegramButton => item !== null)).filter((row) => row.length > 0);
}

/** Telegram's reply_markup for the buttons, or undefined when there are none. */
export function replyMarkup(buttons: TelegramButton[][] | undefined): { inline_keyboard: TelegramButton[][] } | undefined {
  return buttons && buttons.length ? { inline_keyboard: buttons } : undefined;
}

/** A plain string or a post, as a post. */
export function asPost(message: string | TelegramPost): TelegramPost {
  return typeof message === "string" ? { text: message } : message;
}
