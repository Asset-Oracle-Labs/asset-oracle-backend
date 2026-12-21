import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { cardImageProblem, isCardId, newCardId, settledCardCondition, SHARE_CARD_DAYS } = await import("./shareCards.js");
const { cardFileName, cardPageMode, shareLinks } = await import("../routes/shareCards.js");

function png(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

test("only a PNG of the card's exact size is accepted", () => {
  assert.equal(cardImageProblem(png(1080, 1350)), null);
  assert.match(cardImageProblem(png(1080, 1080)) ?? "", /1080×1350/);
  assert.match(cardImageProblem(Buffer.from("<svg>not a png</svg>".padEnd(64, " "))) ?? "", /PNG/);
  assert.match(cardImageProblem(Buffer.alloc(3_000_000)) ?? "", /2 MB/);
});

test("card ids are 10 safe characters and cards last 10 days", () => {
  const id = newCardId();
  assert.ok(isCardId(id));
  assert.equal(id.length, 10);
  assert.equal(isCardId("../etc/pwd"), false);
  assert.equal(SHARE_CARD_DAYS, 10);
});

test("share links carry the card page, so the post previews the card", () => {
  const links = shareLinks("https://backend.assetoracleapp.xyz/s/AbCdEfGh23", "My prediction");
  assert.match(links.x, /^https:\/\/twitter\.com\/intent\/tweet\?text=My%20prediction&url=https%3A%2F%2Fbackend/);
  assert.match(links.whatsapp, /^https:\/\/wa\.me\/\?text=My%20prediction%20https%3A/);
  assert.match(links.telegram, /^https:\/\/t\.me\/share\/url\?url=/);
  assert.match(links.facebook, /^https:\/\/www\.facebook\.com\/sharer\/sharer\.php\?u=/);
});

test("each share logo tries its app first, with the website as the fallback", () => {
  const links = shareLinks("https://backend.assetoracleapp.xyz/s/AbCdEfGh23", "My prediction");
  assert.match(links.apps.x, /^twitter:\/\/post\?message=My%20prediction%20https%3A/);
  assert.match(links.apps.whatsapp, /^whatsapp:\/\/send\?text=/);
  assert.match(links.apps.telegram, /^tg:\/\/msg_url\?url=https%3A/);
  assert.match(links.apps.facebook, /^fb:\/\/facewebmodal\/f\?href=https%3A%2F%2Fwww\.facebook\.com%2Fsharer/);
});

test("the page has a save mode, a share mode and a plain view; one file name per card", () => {
  assert.equal(cardPageMode("save"), "save");
  assert.equal(cardPageMode("share"), "share");
  assert.equal(cardPageMode(undefined), "view");
  assert.equal(cardPageMode("<script>"), "view");
  assert.equal(cardFileName("AbCdEfGh23"), "asset-oracle-card-AbCdEfGh23.png");
});

test("a card goes a day after its market settles or refunds, only for the current contract", () => {
  const sql = settledCardCondition("0x334c3c70d2890b3A04e2841018697BA68177185b", 42420);
  assert.match(sql, /manager_address = '0x334c3c70d2890b3a04e2841018697ba68177185b'/);
  assert.match(sql, /chain_id = 42420/);
  assert.match(sql, /'FINALIZATION', 'PAYOUT', 'REFUND'/);
  assert.match(sql, /recorded_at <= NOW\(\) - INTERVAL '24 hours'/);
  assert.match(sql, /c\.created_at <= NOW\(\) - INTERVAL '24 hours'/);
  assert.equal(settledCardCondition("not-an-address", 42420), "FALSE");
  assert.equal(settledCardCondition("0x1'; DROP TABLE x;--", 42420), "FALSE");
});

test("a card's picture is read from the database once, while the card's validity is checked every time", async () => {
  const { database } = await import("../config/database.js");
  const { getShareCard, getShareCardInfo, clearShareCardImageCache } = await import("./shareCards.js");
  const db = database as unknown as { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> };
  const original = db.query;
  const id = newCardId();
  const image = png(1080, 1350);
  let shown = true;
  const imageReads: string[] = [];
  const infoReads: string[] = [];
  db.query = async (sql: string) => {
    if (sql.includes("to_regclass")) return { rows: [{ t: null }] };
    if (sql.startsWith("SELECT image FROM share_cards")) { imageReads.push(sql); return { rows: [{ image }] }; }
    if (sql.includes("FROM share_cards c WHERE c.id = $1")) {
      infoReads.push(sql);
      assert.doesNotMatch(sql, /c\.image/);
      return { rows: shown ? [{ market_id: "7", kind: "win", expires_at: new Date("2030-01-01T00:00:00Z") }] : [] };
    }
    return { rows: [] };
  };
  try {
    clearShareCardImageCache();
    assert.deepEqual((await getShareCard(id))?.image, image);
    assert.deepEqual((await getShareCard(id))?.image, image);
    assert.equal(imageReads.length, 1);
    assert.equal(infoReads.length, 2);
    // The page needs no picture at all.
    assert.equal((await getShareCardInfo(id))?.kind, "win");
    assert.equal(imageReads.length, 1);
    // A card that may no longer be shown is never served from memory.
    shown = false;
    assert.equal(await getShareCard(id), null);
  } finally {
    db.query = original;
    clearShareCardImageCache();
  }
});
