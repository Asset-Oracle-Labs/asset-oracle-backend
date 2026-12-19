import { inflateSync } from "node:zlib";

/**
 * Missing team and player pictures (owner, 19 Dec 2026: "Missing images should be represented by first letters of
 * the name in upper case. Check rugby").
 *
 * API-Sports lists a logo link for every team, but for a team it has no picture of, that link serves a grey
 * 150×150 "image not available" picture with a normal 200 answer (Cardiff Rugby, rugby team 611, on 19 Dec 2026).
 * The site can't tell that picture from a real logo, so it showed it instead of the team's initials. Here the server
 * reads such a link once, recognises the grey picture (or a link that no longer answers), and the link is left out:
 * new markets are made without it, and the market list names it so the site shows the initials instead.
 */

const CHECKED_HOSTS = new Set(["media.api-sports.io"]);
const MAX_BYTES = 300_000;
const FETCH_TIMEOUT_MS = 6_000;
const FAILED_RETRY_MS = 30 * 60_000;
const MAX_CACHE = 5_000;
const BACKGROUND_CONCURRENCY = 3;

type Decoded = { width: number; height: number; rgba: Uint8Array };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Pure: a non-interlaced 8-bit PNG as RGBA pixels, or null for anything else (other depths, interlaced, broken). */
export function decodePng(bytes: Uint8Array): Decoded | null {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 33 || signature.some((value, index) => bytes[index] !== value)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0, height = 0, colorType = -1;
  let palette: Uint8Array | null = null;
  let paletteAlpha: Uint8Array | null = null;
  const data: Uint8Array[] = [];
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const start = offset + 8;
    if (start + length + 4 > bytes.length) return null;
    const chunk = bytes.subarray(start, start + length);
    if (type === "IHDR") {
      if (length !== 13) return null;
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      const bitDepth = chunk[8];
      colorType = chunk[9];
      const interlace = chunk[12];
      if (bitDepth !== 8 || interlace !== 0 || ![0, 2, 3, 4, 6].includes(colorType)) return null;
      if (width < 1 || height < 1 || width * height > 1_000_000) return null;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      paletteAlpha = chunk;
    } else if (type === "IDAT") {
      data.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = start + length + 4;
  }
  if (!width || colorType < 0 || data.length === 0) return null;
  if (colorType === 3 && !palette) return null;
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(data));
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = y * stride;
    const source = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const value = raw[source + x];
      const left = x >= channels ? pixels[row + x - channels] : 0;
      const up = y > 0 ? pixels[row - stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[row - stride + x - channels] : 0;
      let out: number;
      if (filter === 0) out = value;
      else if (filter === 1) out = value + left;
      else if (filter === 2) out = value + up;
      else if (filter === 3) out = value + ((left + up) >> 1);
      else if (filter === 4) out = value + paeth(left, up, upLeft);
      else return null;
      pixels[row + x] = out & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    const at = index * channels, to = index * 4;
    if (colorType === 0) { rgba[to] = rgba[to + 1] = rgba[to + 2] = pixels[at]; rgba[to + 3] = 255; }
    else if (colorType === 4) { rgba[to] = rgba[to + 1] = rgba[to + 2] = pixels[at]; rgba[to + 3] = pixels[at + 1]; }
    else if (colorType === 2) { rgba[to] = pixels[at]; rgba[to + 1] = pixels[at + 1]; rgba[to + 2] = pixels[at + 2]; rgba[to + 3] = 255; }
    else if (colorType === 6) { rgba.set(pixels.subarray(at, at + 4), to); }
    else {
      const entry = pixels[at];
      if (entry * 3 + 2 >= palette!.length) return null;
      rgba[to] = palette![entry * 3]; rgba[to + 1] = palette![entry * 3 + 1]; rgba[to + 2] = palette![entry * 3 + 2];
      rgba[to + 3] = paletteAlpha && entry < paletteAlpha.length ? paletteAlpha[entry] : 255;
    }
  }
  return { width, height, rgba };
}

/**
 * Pure: whether a picture is API-Sports' "image not available" stand-in. That picture is 150×150, fully opaque,
 * only greys, with a light grey (#e6e6e6) background that runs round the whole edge and fills most of it. Real logos
 * have colour, a transparent or white or dark background, or another size, so they don't match.
 */
export function isMissingLogoPicture(bytes: Uint8Array): boolean {
  const image = decodePng(bytes);
  if (!image || image.width !== 150 || image.height !== 150) return false;
  const { width, height, rgba } = image;
  const background = rgba[0];
  if (background < 200 || background > 245) return false;
  const near = (value: number) => Math.abs(value - background) <= 8;
  let backgroundCount = 0;
  for (let index = 0; index < width * height; index++) {
    const r = rgba[index * 4], g = rgba[index * 4 + 1], b = rgba[index * 4 + 2], a = rgba[index * 4 + 3];
    if (a < 250 || Math.max(r, g, b) - Math.min(r, g, b) > 6) return false;
    const x = index % width, y = Math.floor(index / width);
    const edge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
    if (edge && !near(r)) return false;
    if (near(r)) backgroundCount++;
  }
  return backgroundCount >= width * height * 0.5;
}

/** Pure: whether this logo link is one the server checks (API-Sports' own media host, over https). */
export function isCheckedLogoUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && CHECKED_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

type CacheEntry = { missing: boolean } | { failedAt: number };
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<boolean | null>>();
const backgroundQueue: string[] = [];
let backgroundRunning = 0;

type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: "follow" | "error" | "manual" }) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

let fetchImpl: FetchLike = (url, init) => fetch(url, init);

/** Tests only: replace the network call and clear what was learnt. */
export function setLogoFetchForTests(next: FetchLike | null): void {
  fetchImpl = next ?? ((url, init) => fetch(url, init));
  cache.clear();
  inFlight.clear();
  backgroundQueue.length = 0;
}

function remember(url: string, entry: CacheEntry): void {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
  cache.set(url, entry);
}

/** Reads one logo link: true when it is missing (gone, or the grey stand-in), false when it is a real picture, null when it couldn't be read. */
async function readLogo(url: string): Promise<boolean | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: "image/png,image/*" }, redirect: "error" });
    if (response.status === 404 || response.status === 410) return true;
    if (!response.ok) return null;
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.length > MAX_BYTES) return false;
    return isMissingLogoPicture(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function check(url: string): Promise<boolean | null> {
  const running = inFlight.get(url);
  if (running) return running;
  const job = readLogo(url).then((missing) => {
    remember(url, missing === null ? { failedAt: Date.now() } : { missing });
    return missing;
  }).finally(() => inFlight.delete(url));
  inFlight.set(url, job);
  return job;
}

function needsCheck(url: string): boolean {
  const entry = cache.get(url);
  if (!entry) return true;
  return "failedAt" in entry && Date.now() - entry.failedAt > FAILED_RETRY_MS;
}

/**
 * For a new market: the logo link, or null when it is API-Sports' grey stand-in or gone. A link that can't be read
 * right now is kept, since the site still falls back to the initials when a picture fails to load.
 */
export async function usableLogoUrl(url: string | null | undefined): Promise<string | null> {
  if (!url) return null;
  if (!isCheckedLogoUrl(url)) return url;
  const entry = cache.get(url);
  if (entry && "missing" in entry) return entry.missing ? null : url;
  const missing = await check(url);
  return missing === true ? null : url;
}

function pumpBackground(): void {
  while (backgroundRunning < BACKGROUND_CONCURRENCY && backgroundQueue.length) {
    const url = backgroundQueue.shift()!;
    if (!needsCheck(url) || inFlight.has(url)) continue;
    backgroundRunning++;
    void check(url).finally(() => {
      backgroundRunning--;
      pumpBackground();
    });
  }
}

/**
 * For the market list: which of these logo links are already known to be missing. Links not checked yet are read
 * in the background (a few at a time), so the next list names them; the list itself never waits for a picture.
 */
export function knownMissingLogos(urls: Iterable<unknown>): Set<string> {
  const missing = new Set<string>();
  for (const url of urls) {
    if (!isCheckedLogoUrl(url)) continue;
    const entry = cache.get(url);
    if (entry && "missing" in entry && entry.missing) missing.add(url);
    else if (needsCheck(url) && !inFlight.has(url) && !backgroundQueue.includes(url) && backgroundQueue.length < MAX_CACHE) {
      backgroundQueue.push(url);
    }
  }
  pumpBackground();
  return missing;
}

/** Pure: the team logo links a market's rule names (football, NBA, NFL, rugby, UFC and the rest). */
export function marketLogoUrls(rule: unknown): string[] {
  const query = (rule as { query?: Record<string, unknown> } | null | undefined)?.query;
  if (!query || typeof query !== "object") return [];
  return [query.homeCrest, query.awayCrest].filter((value): value is string => typeof value === "string" && value.length > 0);
}
