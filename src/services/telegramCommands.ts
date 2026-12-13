import { createHash } from "node:crypto";
/** Bot commands, kept free of database imports so they can be tested on their own. */

/** Reply text for a private message. Pure, so it can be tested. */
export function parseBotCommand(text: string | undefined): { kind: "link"; code: string } | { kind: "stop" } | { kind: "help" } | null {
  const value = (text ?? "").trim();
  const start = /^\/start(?:@\w+)?(?:\s+([A-Za-z0-9_-]{8,64}))?$/.exec(value);
  if (start) return start[1] ? { kind: "link", code: start[1] } : { kind: "help" };
  if (/^\/stop(?:@\w+)?$/.test(value)) return { kind: "stop" };
  if (/^\/help(?:@\w+)?$/.test(value)) return { kind: "help" };
  return null;
}


/**
 * Deep security audit (12 Dec 2026), D12: the database keeps only a fingerprint (SHA-256) of each Telegram link code,
 * so anyone who can see the table (the owner's database viewer included) can't use a code to link a wallet.
 */
export function linkCodeHash(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/**
 * The bot's own ID: the number before the colon in its token (123456789:AA... -> "123456789"). It is public (it is
 * also the bot's user ID), so it can be stored. Lets one database tell links and offsets of one bot from another's.
 */
export function botIdFromToken(token: string | null | undefined): string | null {
  return /^(\d+):/.exec(token?.trim() ?? "")?.[1] ?? null;
}
