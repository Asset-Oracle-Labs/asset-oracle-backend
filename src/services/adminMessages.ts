import { escapeHtml, ownerTagLine, tableBlock, type TableColumn } from "./botDigests.js";

/**
 * One layout for every admin (and other one-off) Telegram message, matching the validators' digests:
 *
 *   <b>⛽ Title</b>
 *   A short line or two.
 *   [table, when the message has several values or several items]
 *   👉 What to do.
 *   Owner: @tag
 *
 * Every value is escaped here; callers pass plain text (or `code(...)` for an address).
 */

export type Fact = [label: string, value: string];
export type AdminCard = {
  icon: string;
  title: string;
  /** Plain-text lines under the title. */
  lines?: Array<string | null | undefined | false>;
  /** Label/value pairs shown as a two-column table. */
  facts?: Fact[];
  /** A table with its own columns (several items). */
  table?: { columns: TableColumn[]; rows: string[][] };
  /** What the owner should do, if anything. */
  action?: string;
  /** Tag the owner (default true when there is an action). */
  tagOwner?: boolean;
};

const FACT_COLUMNS = (facts: Fact[]): TableColumn[] => [
  { header: "Item", width: Math.min(18, Math.max(6, ...facts.map(([label]) => label.length))) },
  { header: "Value", width: Math.min(26, Math.max(8, ...facts.map(([, value]) => value.length))) },
];

/** A short wallet address for tables: 0x1234…abcd. */
export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** Pure: the message as Telegram HTML. */
export function adminCard(card: AdminCard): string {
  const out: string[] = [`<b>${card.icon} ${escapeHtml(card.title)}</b>`];
  const lines = (card.lines ?? []).filter((line): line is string => typeof line === "string" && line.trim() !== "");
  out.push(...lines.map((line) => escapeHtml(line)));
  const facts = (card.facts ?? []).filter(([, value]) => value !== "");
  if (facts.length > 0) out.push("", tableBlock(FACT_COLUMNS(facts), facts.map(([label, value]) => [label, value])));
  if (card.table && card.table.rows.length > 0) out.push("", tableBlock(card.table.columns, card.table.rows));
  if (card.action) out.push("", `👉 ${escapeHtml(card.action)}`);
  if (card.tagOwner ?? Boolean(card.action)) {
    const tag = ownerTagLine();
    if (tag) out.push(tag);
  }
  // No blank line straight after the title, and never two blank lines in a row.
  return out.filter((line, index, all) => !(line === "" && (index === 1 || all[index - 1] === ""))).join("\n");
}
