import { randomBytes } from "node:crypto";
import { database } from "../config/database.js";

/**
 * Share cards: the picture a person makes on a market page ("Share my prediction" / "Share my win"), kept so it has
 * its own link to download or share. Only signed-in wallets can store one, only pictures of the card's exact size are
 * accepted, a wallet can store at most MAX_PER_WALLET_PER_HOUR, and every card is deleted SHARE_CARD_DAYS after it is
 * made (on both networks, whatever the plan).
 */
export const SHARE_CARD_DAYS = 10;
export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1350;
export const MAX_CARD_BYTES = 2_000_000;
export const MAX_PER_WALLET_PER_HOUR = 20;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Pure: why a picture is refused, or null when it is a PNG of the card's exact size. */
export function cardImageProblem(image: Buffer): string | null {
  if (image.length < 33 || image.length > MAX_CARD_BYTES) return "The card must be a PNG of at most 2 MB.";
  if (!image.subarray(0, 8).equals(PNG_SIGNATURE) || image.toString("ascii", 12, 16) !== "IHDR") return "The card must be a PNG picture.";
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  if (width !== CARD_WIDTH || height !== CARD_HEIGHT) return `The card must be ${CARD_WIDTH}×${CARD_HEIGHT} pixels.`;
  return null;
}

/** Pure: a short, unguessable id for a card's link (10 characters, no look-alike letters). */
export function newCardId(bytes: Buffer = randomBytes(10)): string {
  let id = "";
  for (const byte of bytes) id += ID_ALPHABET[byte % ID_ALPHABET.length];
  return id;
}

export function isCardId(value: string): boolean {
  return /^[A-Za-z0-9]{10}$/.test(value);
}

let ready: Promise<void> | null = null;

export function initializeShareCardStore(): Promise<void> {
  ready ??= (async () => {
    await database.query(`
      CREATE TABLE IF NOT EXISTS share_cards (
        id TEXT PRIMARY KEY,
        wallet_address TEXT NOT NULL,
        market_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('prediction', 'win')),
        image BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      )
    `);
    await database.query("CREATE INDEX IF NOT EXISTS share_cards_wallet_created_idx ON share_cards (wallet_address, created_at DESC)");
    await database.query("CREATE INDEX IF NOT EXISTS share_cards_expires_idx ON share_cards (expires_at)");
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

/** Deletes every card past its 10 days. Cheap; run before each new card and by the daily clean-up. */
export async function deleteExpiredShareCards(): Promise<number> {
  await initializeShareCardStore();
  const result = await database.query("DELETE FROM share_cards WHERE expires_at <= NOW()");
  return result.rowCount ?? 0;
}

export type StoreResult = { ok: true; id: string; expiresAt: string } | { ok: false; status: number; error: string };

export async function storeShareCard(input: { wallet: string; marketId: string; kind: "prediction" | "win"; image: Buffer }): Promise<StoreResult> {
  const problem = cardImageProblem(input.image);
  if (problem) return { ok: false, status: 400, error: problem };
  await initializeShareCardStore();
  await deleteExpiredShareCards();
  const wallet = input.wallet.toLowerCase();
  const recent = await database.query<{ n: string }>(
    "SELECT COUNT(*) AS n FROM share_cards WHERE wallet_address = $1 AND created_at > NOW() - INTERVAL '1 hour'",
    [wallet],
  );
  if (Number(recent.rows[0]?.n ?? 0) >= MAX_PER_WALLET_PER_HOUR) {
    return { ok: false, status: 429, error: "You've made a lot of cards in the last hour. Try again later." };
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = newCardId();
    const saved = await database.query<{ expires_at: Date }>(
      `INSERT INTO share_cards (id, wallet_address, market_id, kind, image, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(days => $6))
       ON CONFLICT (id) DO NOTHING
       RETURNING expires_at`,
      [id, wallet, input.marketId, input.kind, input.image, SHARE_CARD_DAYS],
    );
    if (saved.rows[0]) return { ok: true, id, expiresAt: new Date(saved.rows[0].expires_at).toISOString() };
  }
  return { ok: false, status: 500, error: "The card could not be saved. Try again." };
}

export async function getShareCard(id: string): Promise<{ image: Buffer; marketId: string; kind: string; expiresAt: Date } | null> {
  if (!isCardId(id)) return null;
  await initializeShareCardStore();
  const result = await database.query<{ image: Buffer; market_id: string; kind: string; expires_at: Date }>(
    "SELECT image, market_id, kind, expires_at FROM share_cards WHERE id = $1 AND expires_at > NOW()",
    [id],
  );
  const row = result.rows[0];
  return row ? { image: row.image, marketId: row.market_id, kind: row.kind, expiresAt: new Date(row.expires_at) } : null;
}
