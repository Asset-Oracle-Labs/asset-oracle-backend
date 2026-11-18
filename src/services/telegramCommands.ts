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

