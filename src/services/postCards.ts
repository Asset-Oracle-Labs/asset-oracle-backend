import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CARD_CHARACTERS, CARD_WIDTHS } from "./postCardFonts.js";

/**
 * The picture on top of each main-channel post (owner, 13 Dec 2026): a 1200×675 card in the website's look, with the
 * Asset Oracle mark, a coloured label, the question and the crowd's odds bar, or the week's top three predictors on a
 * podium (redesigned 19 Dec 2026).
 * The card is built as SVG (pure, so it can be tested) and drawn to PNG with resvg and the fonts in assets/post-cards.
 */

export const CARD_W = 1200;
export const CARD_H = 675;
const PAD = 56;

const WHITE = "#F5F8FA";
const MUTED = "#8AA0B2";
export const CARD_COLORS = { cyan: "#12D9F5", green: "#2EE59D", red: "#FF6B7A", gold: "#F5C542" } as const;

/** The label colour for a market's category, as on the website's preview picture. */
export function categoryColor(category: string | null | undefined): string {
  switch ((category ?? "").trim().toLowerCase()) {
    case "sports": return "#5B8CFF";
    case "rwa": return CARD_COLORS.green;
    case "economics": return CARD_COLORS.gold;
    case "regional": return "#FF7A9A";
    default: return CARD_COLORS.cyan;
  }
}

type Weight = keyof typeof CARD_WIDTHS;
const WEIGHT_NUMBER: Record<Weight, number> = { Medium: 500, Bold: 700, ExtraBold: 800, Black: 900 };
const INDEX = new Map([...CARD_CHARACTERS].map((char, index) => [char, index]));

/** Pure: how wide a text is drawn, in pixels, in one of the bundled Inter weights. */
export function textWidth(text: string, weight: Weight, size: number, letterSpacing = 0): number {
  let total = 0;
  for (const char of text) {
    const index = INDEX.get(char);
    total += ((index === undefined ? 600 : CARD_WIDTHS[weight][index]) / 1000) * size + letterSpacing;
  }
  return total;
}

/** Pure: the text cut to fit `width`, with "…" when cut. */
export function fitText(text: string, weight: Weight, size: number, width: number): string {
  if (textWidth(text, weight, size) <= width) return text;
  let cut = text;
  while (cut.length > 1 && textWidth(`${cut}…`, weight, size) > width) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/** Pure: words in lines no wider than `width`; a single word too long for a line is cut. */
export function wrapText(text: string, weight: Weight, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (!line || textWidth(next, weight, size) <= width) line = next;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.map((item) => fitText(item, weight, size, width));
}

/** Pure: the question in at most three lines, in the biggest size that fits (62, 54 or 48 px; cut at the end if needed). */
export function questionLines(question: string): { lines: string[]; size: number } {
  const width = CARD_W - PAD * 2;
  for (const size of [62, 54, 48]) {
    const lines = wrapText(question, "ExtraBold", size, width);
    if (lines.length <= 3) return { lines, size };
  }
  const lines = wrapText(question, "ExtraBold", 48, width).slice(0, 3);
  lines[2] = fitText(`${lines[2]} …`, "ExtraBold", 48, width);
  return { lines, size: 48 };
}

const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const font = (weight: Weight) => `font-family="Inter" font-weight="${WEIGHT_NUMBER[weight]}"`;

let markData: string | null = null;
function markHref(): string {
  if (markData === null) {
    try {
      markData = `data:image/png;base64,${readFileSync(asset("mark.png")).toString("base64")}`;
    } catch {
      markData = "";
    }
  }
  return markData;
}

function asset(name: string): string {
  return fileURLToPath(new URL(`../../assets/post-cards/${name}`, import.meta.url));
}

function frame(accent: string, body: string, label: string): string {
  const chipSize = 22;
  const chipSpacing = 1.6;
  const chipW = textWidth(label, "Bold", chipSize, chipSpacing) + 28 + 18;
  const chipX = CARD_W - PAD - chipW;
  const mark = markHref();
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#061620"/><stop offset="1" stop-color="#0C2A38"/></linearGradient>
<radialGradient id="glow" cx="1060" cy="40" r="460" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${accent}" stop-opacity="0.30"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
<radialGradient id="glow2" cx="40" cy="700" r="360" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${CARD_COLORS.green}" stop-opacity="0.12"/><stop offset="1" stop-color="${CARD_COLORS.green}" stop-opacity="0"/></radialGradient>
<pattern id="grid" width="48" height="48" patternUnits="userSpaceOnUse"><path d="M48 0H0V48" fill="none" stroke="#FFFFFF" stroke-opacity="0.04" stroke-width="1"/></pattern>
<linearGradient id="yes" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${CARD_COLORS.cyan}"/><stop offset="1" stop-color="${CARD_COLORS.green}"/></linearGradient>
</defs>
<rect width="${CARD_W}" height="${CARD_H}" fill="url(#bg)"/>
<rect width="${CARD_W}" height="${CARD_H}" fill="url(#grid)"/>
<rect width="${CARD_W}" height="${CARD_H}" fill="url(#glow)"/>
<rect width="${CARD_W}" height="${CARD_H}" fill="url(#glow2)"/>
${mark ? `<image href="${mark}" x="${PAD}" y="44" width="58" height="58"/>` : ""}
<text x="128" y="84" ${font("Bold")} font-size="24" letter-spacing="3.2" fill="${WHITE}">ASSET ORACLE</text>
<rect x="${chipX.toFixed(1)}" y="46" width="${chipW.toFixed(1)}" height="46" rx="23" fill="${accent}" fill-opacity="0.13" stroke="${accent}" stroke-opacity="0.6" stroke-width="2"/>
<circle cx="${(chipX + 20).toFixed(1)}" cy="69" r="6" fill="${accent}"/>
<text x="${(chipX + 32).toFixed(1)}" y="77" ${font("Bold")} font-size="${chipSize}" letter-spacing="${chipSpacing}" fill="${accent}">${esc(label)}</text>
${body}
</svg>`;
}

export type QuestionCard = {
  label: string;
  accent: string;
  category: string | null;
  question: string;
  /** The crowd's YES share (0–100), or null when nobody has predicted yet. */
  yesPercent: number | null;
  leftFoot: string;
  rightFoot: string;
};

/** Pure: the SVG of a market card (the top trending market). */
export function questionCardSvg(card: QuestionCard): string {
  const parts: string[] = [];
  const category = (card.category ?? "").trim().toUpperCase();
  if (category) parts.push(`<text x="${PAD}" y="190" ${font("Bold")} font-size="22" letter-spacing="1" fill="${categoryColor(card.category)}">${esc(category)}</text>`);
  const { lines, size } = questionLines(card.question);
  let y = 262;
  for (const line of lines) {
    parts.push(`<text x="${PAD}" y="${y}" ${font("ExtraBold")} font-size="${size}" fill="${WHITE}">${esc(line)}</text>`);
    y += Math.round(size * 1.2);
  }
  const barY = Math.max(y + 14, 430);
  const barW = CARD_W - PAD * 2;
  if (card.yesPercent === null) {
    parts.push(`<rect x="${PAD}" y="${barY}" width="${barW}" height="22" rx="11" fill="#24394A"/>`);
    parts.push(`<text x="${PAD}" y="${barY + 70}" ${font("ExtraBold")} font-size="34" fill="${CARD_COLORS.cyan}">Be the first to predict</text>`);
  } else {
    const yes = Math.min(100, Math.max(0, Math.round(card.yesPercent)));
    const split = (barW * yes) / 100;
    parts.push(`<rect x="${PAD}" y="${barY}" width="${barW}" height="22" rx="11" fill="#6E3440"/>`);
    if (yes > 0) parts.push(`<rect x="${PAD}" y="${barY}" width="${split.toFixed(1)}" height="22" rx="11" fill="url(#yes)"/>`);
    if (yes > 0 && yes < 100) parts.push(`<rect x="${(PAD + split - 2).toFixed(1)}" y="${barY - 3}" width="4" height="28" fill="#06161E"/>`);
    parts.push(`<text x="${PAD}" y="${barY + 70}" ${font("ExtraBold")} font-size="34" fill="${CARD_COLORS.green}">YES ${yes}%</text>`);
    parts.push(`<text x="${CARD_W - PAD}" y="${barY + 70}" text-anchor="end" ${font("ExtraBold")} font-size="34" fill="${CARD_COLORS.red}">NO ${100 - yes}%</text>`);
  }
  const half = (CARD_W - PAD * 2) / 2 - 12;
  parts.push(`<text x="${PAD}" y="${CARD_H - 42}" ${font("Medium")} font-size="27" fill="${MUTED}">${esc(fitText(card.leftFoot, "Medium", 27, half))}</text>`);
  parts.push(`<text x="${CARD_W - PAD}" y="${CARD_H - 42}" text-anchor="end" ${font("Medium")} font-size="27" fill="${MUTED}">${esc(fitText(card.rightFoot, "Medium", 27, half))}</text>`);
  return frame(card.accent, parts.join("\n"), card.label);
}

export type WinnersCard = {
  week: string;
  /** Up to three rows, first place first. `prize` is that place's prize when the owner wrote one per place. */
  rows: ReadonlyArray<{ wallet: string; score: string; rate: string; prize?: string | null }>;
  foot: string;
};

const MEDALS = ["#F5C542", "#C8D2DE", "#D68C54"];
const PLACES = ["1ST PLACE", "2ND PLACE", "3RD PLACE"];

/** Where each place stands on the podium: first in the middle and tallest, second on the left, third on the right. */
const PODIUM = [
  { x: 414, w: 372, top: 226, medal: 44, wallet: 32, rate: 66 },
  { x: 64, w: 330, top: 258, medal: 36, wallet: 28, rate: 54 },
  { x: 806, w: 330, top: 276, medal: 36, wallet: 28, rate: 54 },
] as const;
const PODIUM_BOTTOM = 618;

/** Small four-pointed sparkles around the title, in the site's colours. */
function sparkle(x: number, y: number, r: number, color: string, opacity: number): string {
  const s = r * 0.28;
  return `<path d="M${x} ${y - r}L${x + s} ${y - s}L${x + r} ${y}L${x + s} ${y + s}L${x} ${y + r}L${x - s} ${y + s}L${x - r} ${y}L${x - s} ${y - s}Z" fill="${color}" fill-opacity="${opacity}"/>`;
}

/** Pure: the SVG of the weekly winners card: a podium of up to three, first place in the middle. */
export function winnersCardSvg(card: WinnersCard): string {
  const mid = CARD_W / 2;
  const parts: string[] = [
    `<defs>
<radialGradient id="podiumGlow" cx="${mid}" cy="330" r="420" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${MEDALS[0]}" stop-opacity="0.14"/><stop offset="1" stop-color="${MEDALS[0]}" stop-opacity="0"/></radialGradient>
<filter id="soft" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="18"/></filter>
${MEDALS.map((color, index) => `<linearGradient id="place${index}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="${index ? 0.16 : 0.24}"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0.025"/></linearGradient>`).join("\n")}
</defs>`,
    `<rect width="${CARD_W}" height="${CARD_H}" fill="url(#podiumGlow)"/>`,
    sparkle(250, 150, 14, CARD_COLORS.gold, 0.9), sparkle(214, 196, 7, CARD_COLORS.cyan, 0.8), sparkle(292, 206, 5, CARD_COLORS.green, 0.7),
    sparkle(950, 150, 14, CARD_COLORS.gold, 0.9), sparkle(986, 196, 7, CARD_COLORS.cyan, 0.8), sparkle(908, 206, 5, CARD_COLORS.green, 0.7),
    `<text x="${mid}" y="168" text-anchor="middle" ${font("ExtraBold")} font-size="52" fill="${WHITE}">Top predictors</text>`,
    `<text x="${mid}" y="208" text-anchor="middle" ${font("Medium")} font-size="24" fill="${MUTED}">${esc(card.week)}</text>`,
  ];
  const rows = card.rows.slice(0, 3);
  // With two winners, the pair is moved to the middle of the card.
  const shift = rows.length === 2 ? (CARD_W - (PODIUM[1].x + PODIUM[0].x + PODIUM[0].w)) / 2 : 0;
  rows.forEach((row, index) => {
    const place = { ...PODIUM[index], x: PODIUM[index].x + shift };
    const color = MEDALS[index];
    const cx = place.x + place.w / 2;
    const h = PODIUM_BOTTOM - place.top;
    if (index === 0) parts.push(`<rect x="${place.x + 24}" y="${place.top + 30}" width="${place.w - 48}" height="${h - 30}" rx="28" fill="${color}" fill-opacity="0.28" filter="url(#soft)"/>`);
    parts.push(`<rect x="${place.x}" y="${place.top}" width="${place.w}" height="${h}" rx="28" fill="#0A1E2A"/>`);
    parts.push(`<rect x="${place.x}" y="${place.top}" width="${place.w}" height="${h}" rx="28" fill="url(#place${index})" stroke="${color}" stroke-opacity="${index ? 0.5 : 0.85}" stroke-width="${index ? 2 : 3}"/>`);
    const medalY = place.top + 22 + place.medal;
    if (index === 0) parts.push(`<circle cx="${cx}" cy="${medalY}" r="${place.medal + 10}" fill="none" stroke="${color}" stroke-opacity="0.35" stroke-width="2" stroke-dasharray="4 7"/>`);
    parts.push(`<circle cx="${cx}" cy="${medalY}" r="${place.medal}" fill="${color}"/>`);
    parts.push(`<circle cx="${cx}" cy="${medalY}" r="${place.medal - 6}" fill="none" stroke="#0A1820" stroke-opacity="0.22" stroke-width="2"/>`);
    parts.push(`<text x="${cx}" y="${medalY + place.medal * 0.36}" text-anchor="middle" ${font("Black")} font-size="${Math.round(place.medal * 1.05)}" fill="#0A1820">${index + 1}</text>`);
    let y = medalY + place.medal + 34;
    parts.push(`<text x="${cx}" y="${y}" text-anchor="middle" ${font("Bold")} font-size="18" letter-spacing="2.4" fill="${color}">${PLACES[index]}</text>`);
    y += place.wallet + 10;
    parts.push(`<text x="${cx}" y="${y}" text-anchor="middle" font-family="DejaVu Sans Mono" font-size="${place.wallet}" fill="${WHITE}">${esc(row.wallet)}</text>`);
    y += place.rate + 4;
    parts.push(`<text x="${cx}" y="${y}" text-anchor="middle" ${font("Black")} font-size="${place.rate}" fill="${index ? WHITE : CARD_COLORS.green}">${esc(row.rate)}</text>`);
    y += 30;
    parts.push(`<text x="${cx}" y="${y}" text-anchor="middle" ${font("Medium")} font-size="22" fill="${MUTED}">${esc(row.score)}</text>`);
    const prize = row.prize?.trim();
    if (prize) {
      const label = fitText(`PRIZE  ${prize.toUpperCase()}`, "Bold", 18, place.w - 72);
      const pillW = textWidth(label, "Bold", 18, 1.2) + 36;
      const pillY = PODIUM_BOTTOM - 52;
      parts.push(`<rect x="${(cx - pillW / 2).toFixed(1)}" y="${pillY}" width="${pillW.toFixed(1)}" height="36" rx="18" fill="${color}" fill-opacity="0.14" stroke="${color}" stroke-opacity="0.55" stroke-width="1.5"/>`);
      parts.push(`<text x="${cx}" y="${pillY + 24}" text-anchor="middle" ${font("Bold")} font-size="18" letter-spacing="1.2" fill="${color}">${esc(label)}</text>`);
    }
  });
  parts.push(`<text x="${mid}" y="${CARD_H - 22}" text-anchor="middle" ${font("Medium")} font-size="20" fill="${MUTED}">${esc(fitText(card.foot, "Medium", 20, CARD_W - PAD * 2))}</text>`);
  return frame(CARD_COLORS.gold, parts.join("\n"), "WEEKLY WINNERS");
}

/** The card's PNG, 1280 pixels wide (Telegram's largest photo size). */
export async function renderCardPng(svg: string): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  const fontFiles = ["Inter-Medium.otf", "Inter-Bold.otf", "Inter-ExtraBold.otf", "Inter-Black.otf", "DejaVuSansMono.ttf"].map(asset);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: 1280 },
    font: { loadSystemFonts: false, fontFiles, defaultFontFamily: "Inter" },
  });
  return Buffer.from(resvg.render().asPng());
}
