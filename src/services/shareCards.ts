import { randomBytes } from "node:crypto";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";

/**
 * Share cards: the picture a person makes on a market page ("Share my prediction" / "Share my win"), kept so it has
 * its own link to download or share. Only signed-in wallets can store one, only pictures of the card's exact size are
 * accepted, a wallet can store at most MAX_PER_WALLET_PER_HOUR. A card goes SETTLED_GRACE_HOURS after its market is
 * settled or made refundable (and at least that long after the card was made, so a win card made later still gets
 * its day), and in any case SHARE_CARD_DAYS after it is made (on both networks, whatever the plan).
 */
export const SHARE_CARD_DAYS = 10;
export const SETTLED_GRACE_HOURS = 24;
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

/**
 * Pure: SQL that is true for a card (alias c) whose market on the current contract was settled or made refundable
 * more than SETTLED_GRACE_HOURS ago, when the card is also at least that old. The bot records FINALIZATION, PAYOUT
 * and REFUND for each market it settles or refunds. "FALSE" when no valid current contract is configured.
 */
export function settledCardCondition(manager: string | undefined = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, chainId: number = NETWORK.chainId): string {
  const address = manager?.trim().toLowerCase() ?? "";
  if (!/^0x[0-9a-f]{40}$/.test(address) || !Number.isInteger(chainId)) return "FALSE";
  return `(c.created_at <= NOW() - INTERVAL '${SETTLED_GRACE_HOURS} hours' AND EXISTS (
    SELECT 1 FROM market_lifecycle_transactions t
    WHERE t.chain_id = ${chainId} AND t.manager_address = '${address}' AND t.market_id = c.market_id
      AND t.transaction_type IN ('FINALIZATION', 'PAYOUT', 'REFUND')
      AND t.recorded_at <= NOW() - INTERVAL '${SETTLED_GRACE_HOURS} hours'))`;
}

/** The settled rule, once the bot's table exists (the bot makes it; before that only the 10 days apply). */
async function settledRule(): Promise<string> {
  const exists = await database.query<{ t: string | null }>("SELECT to_regclass('market_lifecycle_transactions')::text AS t");
  return exists.rows[0]?.t ? settledCardCondition() : "FALSE";
}

/** Deletes every card past its 10 days or a day after its market settled. Cheap; run before each new card and daily. */
export async function deleteExpiredShareCards(): Promise<number> {
  await initializeShareCardStore();
  const result = await database.query(`DELETE FROM share_cards c WHERE c.expires_at <= NOW() OR ${await settledRule()}`);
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

/**
 * A card's picture never changes once stored (its id is new and the insert never overwrites), so the pictures last
 * read are kept in memory. Each picture is about 1 MB, and every byte the database sends counts toward its monthly
 * data limit (owner, 21 Dec 2026). Whether the card may still be shown is checked in the database on every request.
 */
const IMAGE_CACHE_MAX_BYTES = 40 * 1024 * 1024;
const imageCache = new Map<string, Buffer>();
let imageCacheBytes = 0;

function keepImage(id: string, image: Buffer): void {
  if (image.length > IMAGE_CACHE_MAX_BYTES) return;
  const previous = imageCache.get(id);
  if (previous) { imageCache.delete(id); imageCacheBytes -= previous.length; }
  imageCache.set(id, image);
  imageCacheBytes += image.length;
  while (imageCacheBytes > IMAGE_CACHE_MAX_BYTES) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    imageCacheBytes -= imageCache.get(oldest)?.length ?? 0;
    imageCache.delete(oldest);
  }
}

/** Test helper. */
export function clearShareCardImageCache(): void {
  imageCache.clear();
  imageCacheBytes = 0;
}

/** A card's details without its picture, when it may still be shown (same rule as getShareCard). */
export async function getShareCardInfo(id: string): Promise<{ marketId: string; kind: string; expiresAt: Date } | null> {
  if (!isCardId(id)) return null;
  await initializeShareCardStore();
  const result = await database.query<{ market_id: string; kind: string; expires_at: Date }>(
    `SELECT c.market_id, c.kind, c.expires_at FROM share_cards c WHERE c.id = $1 AND c.expires_at > NOW() AND NOT ${await settledRule()}`,
    [id],
  );
  const row = result.rows[0];
  return row ? { marketId: row.market_id, kind: row.kind, expiresAt: new Date(row.expires_at) } : null;
}

export async function getShareCard(id: string): Promise<{ image: Buffer; marketId: string; kind: string; expiresAt: Date } | null> {
  const info = await getShareCardInfo(id);
  if (!info) return null;
  let image = imageCache.get(id);
  if (!image) {
    const result = await database.query<{ image: Buffer }>("SELECT image FROM share_cards WHERE id = $1", [id]);
    image = result.rows[0]?.image;
    if (!image) return null;
    keepImage(id, image);
  }
  return { image, ...info };
}
