import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import {
  decodePng,
  isMissingLogoPicture,
  knownMissingLogos,
  marketLogoUrls,
  setLogoFetchForTests,
  usableLogoUrl,
} from "./logoPlaceholder.js";

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A small PNG encoder for tests: RGBA pixels, each row with the given filter (0 none, 1 sub, 2 up). */
function encodePng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number], filter = 0): Buffer {
  const stride = width * 4;
  const plain = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) plain.set(pixel(x, y), y * stride + x * 4);
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const value = plain[y * stride + i];
      const left = i >= 4 ? plain[y * stride + i - 4] : 0;
      const up = y > 0 ? plain[(y - 1) * stride + i] : 0;
      raw[y * (stride + 1) + 1 + i] = (value - (filter === 1 ? left : filter === 2 ? up : 0)) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

const grey = (value: number): [number, number, number, number] => [value, value, value, 255];
/** The look of API-Sports' stand-in: light grey ground, a darker grey camera in the middle. */
const standIn = (filter = 0) => encodePng(150, 150, (x, y) => (x > 30 && x < 120 && y > 15 && y < 90 ? grey(153) : grey(230)), filter);

test("API-Sports' grey 'image not available' picture is recognised (Cardiff Rugby, 19 Dec 2026)", () => {
  // The real stand-in, as the browser drew it from media.api-sports.io/rugby/teams/611.png.
  const real = readFileSync(new URL("./fixtures/api-sports-missing-logo.png", import.meta.url));
  assert.equal(decodePng(real)?.width, 150);
  assert.equal(isMissingLogoPicture(real), true);
  for (const filter of [0, 1, 2]) assert.equal(isMissingLogoPicture(standIn(filter)), true, `filter ${filter}`);
});

test("real logos are kept: colour, a dark or white or see-through ground, or another size", () => {
  // A colourful crest.
  assert.equal(isMissingLogoPicture(encodePng(150, 150, (x) => (x < 75 ? [200, 30, 40, 255] : [230, 230, 230, 255]))), false);
  // Black and white on black, like the Sharks (170×150).
  assert.equal(isMissingLogoPicture(encodePng(170, 150, (x, y) => (x > 40 && x < 120 && y > 30 && y < 110 ? grey(250) : grey(0)))), false);
  // A grey logo on white, 150×150.
  assert.equal(isMissingLogoPicture(encodePng(150, 150, (x, y) => (x > 30 && x < 120 && y > 30 && y < 120 ? grey(120) : grey(255)))), false);
  // A grey logo on a see-through ground.
  assert.equal(isMissingLogoPicture(encodePng(150, 150, (x, y) => (x > 30 && x < 120 && y > 30 && y < 120 ? grey(120) : [230, 230, 230, 0]))), false);
  // Mostly a large dark shape on a thin light-grey frame: not the stand-in.
  assert.equal(isMissingLogoPicture(encodePng(150, 150, (x, y) => (x > 3 && x < 146 && y > 3 && y < 146 ? grey(60) : grey(230)))), false);
  // Not a PNG at all.
  assert.equal(isMissingLogoPicture(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), false);
  assert.equal(decodePng(Buffer.from("not a picture")), null);
});

test("a new market leaves out a stand-in or gone logo and keeps a real one or one it couldn't read", async () => {
  const served: Record<string, { status: number; body?: Buffer }> = {
    "https://media.api-sports.io/rugby/teams/611.png": { status: 200, body: standIn() },
    "https://media.api-sports.io/rugby/teams/302.png": { status: 200, body: encodePng(170, 150, () => grey(0)) },
    "https://media.api-sports.io/rugby/teams/9999.png": { status: 404 },
    "https://media.api-sports.io/rugby/teams/500.png": { status: 503 },
  };
  let calls = 0;
  setLogoFetchForTests(async (url) => {
    calls++;
    const answer = served[url] ?? { status: 404 };
    return { ok: answer.status === 200, status: answer.status, arrayBuffer: async () => new Uint8Array(answer.body ?? []).buffer };
  });
  try {
    assert.equal(await usableLogoUrl("https://media.api-sports.io/rugby/teams/611.png"), null);
    assert.equal(await usableLogoUrl("https://media.api-sports.io/rugby/teams/302.png"), "https://media.api-sports.io/rugby/teams/302.png");
    assert.equal(await usableLogoUrl("https://media.api-sports.io/rugby/teams/9999.png"), null);
    assert.equal(await usableLogoUrl("https://media.api-sports.io/rugby/teams/500.png"), "https://media.api-sports.io/rugby/teams/500.png");
    // Other hosts are never read; nothing is no logo.
    assert.equal(await usableLogoUrl("https://crests.football-data.org/57.png"), "https://crests.football-data.org/57.png");
    assert.equal(await usableLogoUrl(null), null);
    const before = calls;
    // A link already read is not read again.
    assert.equal(await usableLogoUrl("https://media.api-sports.io/rugby/teams/611.png"), null);
    assert.equal(calls, before);
  } finally {
    setLogoFetchForTests(null);
  }
});

test("the market list names known stand-ins and reads new links in the background, without waiting", async () => {
  setLogoFetchForTests(async (url) => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => new Uint8Array(url.endsWith("/611.png") ? standIn() : encodePng(150, 150, () => [10, 120, 200, 255])).buffer,
  }));
  try {
    const urls = ["https://media.api-sports.io/rugby/teams/611.png", "https://media.api-sports.io/rugby/teams/396.png", "https://crests.football-data.org/57.png"];
    assert.deepEqual([...knownMissingLogos(urls)], []);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([...knownMissingLogos(urls)], ["https://media.api-sports.io/rugby/teams/611.png"]);
  } finally {
    setLogoFetchForTests(null);
  }
});

test("a market's team logo links come from its rule", () => {
  assert.deepEqual(marketLogoUrls({ query: { homeCrest: "https://a/1.png", awayCrest: "https://a/2.png" } }), ["https://a/1.png", "https://a/2.png"]);
  assert.deepEqual(marketLogoUrls({ query: { homeTeam: "Bath" } }), []);
  assert.deepEqual(marketLogoUrls(null), []);
});
