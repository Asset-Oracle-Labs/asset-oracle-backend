/** Pure rules for what a wallet has seen in the bell; the store is notificationReads.ts. */
export type NotificationReads = { at: string | null; keys: string[] };

export const SEEN_KEYS_LIMIT = 300;
export const SEEN_KEYS_PER_CALL = 100;
const KEY_PATTERN = /^[A-Za-z0-9:_.\-]{1,160}$/;

/** Pure: the keys a request may add: plain keys only, at most SEEN_KEYS_PER_CALL, no repeats. */
export function cleanSeenKeys(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<string>();
  for (const key of input) {
    if (typeof key === "string" && KEY_PATTERN.test(key)) out.add(key);
    if (out.size >= SEEN_KEYS_PER_CALL) break;
  }
  return [...out];
}

/** Pure: the kept keys after adding `incoming`. The newest go last, and the oldest drop off past the limit. */
export function mergeSeenKeys(existing: readonly string[], incoming: readonly string[], limit = SEEN_KEYS_LIMIT): string[] {
  const added = new Set(incoming);
  return [...existing.filter((key) => !added.has(key)), ...added].slice(-limit);
}
