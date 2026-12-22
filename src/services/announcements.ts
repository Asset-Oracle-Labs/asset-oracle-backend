import { database } from "../config/database.js";

/**
 * Announcements (owner, 22 Dec 2026): short notes the owner posts, such as a new market type or a maintenance window.
 * They show in the site's notification bell under Announcements, beside the wallet's own Trades notifications.
 */

export type Announcement = { id: number; title: string; body: string; createdAt: string };

/** Pure: a title and body trimmed, or an error. */
export function checkAnnouncement(title: string, body: string): { ok: true; title: string; body: string } | { ok: false; error: string } {
  const t = title.trim().replace(/\s+/g, " ");
  const b = body.trim();
  if (t.length < 3 || t.length > 80) return { ok: false, error: "The title needs 3 to 80 characters." };
  if (b.length > 400) return { ok: false, error: "The text can be 400 characters at most." };
  return { ok: true, title: t, body: b };
}

let ready: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  ready ??= database.query(`
    CREATE TABLE IF NOT EXISTS site_announcements (
      id SERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), removed_at TIMESTAMPTZ
    )`).then(() => undefined).catch((error) => { ready = null; throw error; });
  return ready;
}

/** The newest announcements still up, newest first. */
export async function listAnnouncements(limit = 20): Promise<Announcement[]> {
  await ensureTable();
  const rows = await database.query<{ id: number; title: string; body: string; created_at: Date }>(
    "SELECT id, title, body, created_at FROM site_announcements WHERE removed_at IS NULL ORDER BY created_at DESC LIMIT $1", [limit]);
  return rows.rows.map((row) => ({ id: row.id, title: row.title, body: row.body, createdAt: new Date(row.created_at).toISOString() }));
}

/** Owner: post one. */
export async function postAnnouncement(title: string, body: string, by: string): Promise<Announcement> {
  await ensureTable();
  const row = await database.query<{ id: number; created_at: Date }>(
    "INSERT INTO site_announcements (title, body, created_by) VALUES ($1, $2, $3) RETURNING id, created_at", [title, body, by.toLowerCase()]);
  return { id: row.rows[0]!.id, title, body, createdAt: new Date(row.rows[0]!.created_at).toISOString() };
}

/** Owner: take one down. Returns false when there was none to remove. */
export async function removeAnnouncement(id: number): Promise<boolean> {
  await ensureTable();
  const result = await database.query("UPDATE site_announcements SET removed_at = NOW() WHERE id = $1 AND removed_at IS NULL", [id]);
  return (result.rowCount ?? 0) > 0;
}
