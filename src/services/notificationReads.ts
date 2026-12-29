import { database } from "../config/database.js";
import { mergeSeenKeys, type NotificationReads } from "./notificationReadRules.js";

/**
 * What a wallet has already seen in the bell (owner's request, 29 Dec 2026: the number stayed at 9+ after opening the
 * bell in a phone wallet's built-in browser, which didn't keep the site's own record of what was opened).
 *
 * Kept per wallet: when the bell was last opened, and the keys of the items that were in it then (items with no time,
 * such as markets you follow, go by key). The site counts anything at or before `at`, or with a listed key, as seen.
 * Opening the bell needs no sign-in, like reading it, so anyone could mark a wallet's bell as opened; that only clears
 * the number, never an item.
 */
export { cleanSeenKeys, mergeSeenKeys, SEEN_KEYS_LIMIT, SEEN_KEYS_PER_CALL, type NotificationReads } from "./notificationReadRules.js";

export async function initializeNotificationReadStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS wallet_notification_reads (
      wallet TEXT PRIMARY KEY,
      seen_at TIMESTAMPTZ NOT NULL,
      seen_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

type ReadRow = { seen_at: Date; seen_keys: unknown };

const toReads = (row: ReadRow | undefined): NotificationReads => row
  ? { at: new Date(row.seen_at).toISOString(), keys: Array.isArray(row.seen_keys) ? row.seen_keys.filter((key): key is string => typeof key === "string") : [] }
  : { at: null, keys: [] };

/** What `wallet` (lowercase) has seen, or nothing yet. */
export async function getNotificationReads(wallet: string): Promise<NotificationReads> {
  const rows = await database.query<ReadRow>(`SELECT seen_at, seen_keys FROM wallet_notification_reads WHERE wallet = $1`, [wallet]);
  return toReads(rows.rows[0]);
}

/** `wallet` (lowercase) opened the bell now with `keys` in it. The time is the server's, so a phone's clock can't move it. */
export async function markNotificationsSeen(wallet: string, keys: readonly string[]): Promise<NotificationReads> {
  const current = await getNotificationReads(wallet);
  const merged = mergeSeenKeys(current.keys, keys);
  const rows = await database.query<ReadRow>(
    `INSERT INTO wallet_notification_reads (wallet, seen_at, seen_keys, updated_at) VALUES ($1, NOW(), $2::jsonb, NOW())
     ON CONFLICT (wallet) DO UPDATE SET seen_at = GREATEST(wallet_notification_reads.seen_at, NOW()), seen_keys = $2::jsonb, updated_at = NOW()
     RETURNING seen_at, seen_keys`,
    [wallet, JSON.stringify(merged)],
  );
  return toReads(rows.rows[0]);
}
