import { strict as assert } from "node:assert";
import test from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { cardImageProblem, isCardId, newCardId, SHARE_CARD_DAYS } = await import("./shareCards.js");
const { shareLinks } = await import("../routes/shareCards.js");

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
