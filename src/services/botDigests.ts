/**
 * Telegram digests: one table per batch instead of one message per market.
 * Everything here is a pure function (no database, no network) so it is easy to test.
 * The messages use Telegram's HTML mode. Tables are real HTML tables, sent as a rich message first; if Telegram does not accept that, each one is drawn as a monospace grid (+, -, |) so every column and row is separate.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NETWORK } from "../config/network.js";

const HOUR_MS = 3_600_000;

export type Mention = { name: string; id: number };
export type MentionGroups = { owners: Mention[]; creators: Mention[]; validators: Mention[] };

const MENTIONS_FILE = "config/telegram-mentions.json";
let mentionGroups: MentionGroups | undefined;

function cleanMentions(value: unknown): Mention[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Mention => typeof entry?.name === "string" && Number.isSafeInteger(entry?.id) && entry.id > 0)
    .map((entry) => ({ name: entry.name.trim(), id: entry.id }))
    .filter((entry) => entry.name);
}

/** Who gets tagged: the owner on review steps, market creators on approve steps, validators on vote messages. Read once from config/telegram-mentions.json. */
export function getMentionGroups(): MentionGroups {
  if (mentionGroups) return mentionGroups;
  mentionGroups = { owners: [], creators: [], validators: [] };
  try {
    const file = resolve(process.cwd(), MENTIONS_FILE);
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      mentionGroups = { owners: cleanMentions(parsed.owners), creators: cleanMentions(parsed.creators), validators: cleanMentions(parsed.validators) };
    }
  } catch {
    // A bad file must never stop the digests: send them without tags.
  }
  return mentionGroups;
}

/** For tests. */
export function setMentionGroups(groups: MentionGroups | undefined): void {
  mentionGroups = groups;
}

/** A tappable name that notifies the person, with no @username shown. */
function mentionLine(label: string, people: Mention[]): string {
  if (people.length === 0) return "";
  const tags = people.map((person) => `<a href="tg://user?id=${person.id}">${escapeHtml(person.name)}</a>`).join(", ");
  return `${label}: ${tags}`;
}

function withMentions(lines: string[], label: string, people: Mention[]): string {
  const tag = mentionLine(label, people);
  return (tag ? [...lines, tag] : lines).join("\n");
}

/** Review steps are for the owner alone; approve steps are for the market creators. */
function approvalTagLines(items: Array<{ stage: "review" | "approve" }>): string[] {
  const groups = getMentionGroups();
  return [
    items.some((item) => item.stage === "review") ? mentionLine("Owner (review)", groups.owners) : "",
    items.some((item) => item.stage === "approve") ? mentionLine("Market creators (approve)", groups.creators) : "",
  ].filter(Boolean);
}

/** Market creators should approve at least this long before a market closes, so people have time to stake. */
export const APPROVAL_LEAD_MS = 3 * HOUR_MS;
/** Validators are asked to vote this long before the on-chain voting window ends. */
export const VOTE_BUFFER_MS = 15 * 60_000;
/** Reminders go out this long before a deadline. */
export const REMINDER_LEAD_MS = HOUR_MS;
/** Rows per message, so a table never gets close to Telegram's length limit. */
export const DIGEST_ROWS_PER_MESSAGE = 8;
/** Wait for this long after the newest new item before sending, so one batch becomes one table. */
export const DIGEST_QUIET_PERIOD_MS = 90_000;
/** Never hold the oldest new item longer than this, however busy the generator is. */
export const DIGEST_MAX_WAIT_MS = 5 * 60_000;

export function approveByMs(closesAtMs: number): number {
  return closesAtMs - APPROVAL_LEAD_MS;
}

/** The last time validators should vote: a little before the on-chain window closes. */
export function voteByMs(closeMs: number, windowMs: number): number {
  return closeMs + windowMs - VOTE_BUFFER_MS;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** "Sat 22 15:00" in Lagos time. */
export function formatShortLagos(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("hour")}:${get("minute")}`;
}

/** Break a cell into lines of at most `width` characters, so long market names wrap instead of being cut off. */
function wrapCell(value: string, width: number, maxLines: number): string[] {
  const flat = value.replace(/\s+/g, " ").trim();
  if (!flat) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of flat.split(" ")) {
    let rest = word;
    // A single word longer than the column is split across lines.
    while (rest.length > width) {
      if (current) { lines.push(current); current = ""; }
      lines.push(rest.slice(0, width));
      rest = rest.slice(width);
    }
    if (!rest) continue;
    if (!current) current = rest;
    else if (current.length + 1 + rest.length <= width) current = `${current} ${rest}`;
    else { lines.push(current); current = rest; }
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = kept[maxLines - 1]!;
  kept[maxLines - 1] = `${last.slice(0, Math.max(1, width - 1)).trimEnd()}…`;
  return kept;
}

export type TableColumn = { header: string; width: number };

/**
 * A text table drawn like a spreadsheet grid, so every column and row is clearly separate.
 * Long cells wrap onto up to `maxLines` lines and are cut with an ellipsis after that.
 */
export function renderTable(columns: TableColumn[], rows: string[][], maxLines = 3): string {
  const rule = () => "+" + columns.map((column) => "-".repeat(column.width + 2)).join("+") + "+";
  const draw = (cells: string[][]) => {
    const height = Math.max(...cells.map((lines) => lines.length));
    return Array.from({ length: height }, (_unused, lineIndex) =>
      "| " + cells.map((lines, index) => (lines[lineIndex] ?? "").padEnd(columns[index]!.width, " ")).join(" | ") + " |",
    ).join("\n");
  };
  const out = [rule(), draw(columns.map((column) => [column.header])), rule()];
  for (const row of rows) {
    out.push(draw(row.map((value, index) => wrapCell(value, columns[index]!.width, maxLines))));
    out.push(rule());
  }
  return out.join("\n");
}

/**
 * A table as real HTML. Telegram's rich messages draw it as a bordered table; if that is not accepted,
 * `plainHtml` turns it into the monospace grid above. The widths ride along so the grid keeps its shape.
 */
export function tableBlock(columns: TableColumn[], rows: string[][]): string {
  const head = columns.map((column) => `<th>${escapeHtml(column.header)}</th>`).join("");
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("");
  const widths = columns.map((column) => column.width).join(",");
  return `<table border="1" data-w="${widths}"><tr>${head}</tr>${body}</table>`;
}

const TABLE_PATTERN = /(<table[\s\S]*?<\/table>)/g;

const unescapeHtml = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The message for Telegram's rich-message method: every line a paragraph, real tables, "$" written as &#36; (Telegram drops a bare one). */
export function richHtml(html: string): string {
  return html
    .split(TABLE_PATTERN)
    .map((part) =>
      part.startsWith("<table")
        ? part.replace(/ data-w="[^"]*"/, "")
        : part.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => `<p>${line}</p>`).join(""),
    )
    .join("")
    .replace(/\$/g, "&#36;");
}

/** The message for a normal Telegram send: each table becomes the monospace grid inside <pre>. */
export function plainHtml(html: string): string {
  return html.replace(TABLE_PATTERN, (table) => {
    const widths = (/data-w="([^"]*)"/.exec(table)?.[1] ?? "").split(",").map(Number);
    const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) =>
      [...row[1]!.matchAll(/<t[hd]>([\s\S]*?)<\/t[hd]>/g)].map((cell) => unescapeHtml(cell[1]!)),
    );
    const [header = [], ...body] = rows;
    const columns = header.map((title, index) => ({ header: title, width: widths[index] || Math.max(4, title.length) }));
    return `<pre>${escapeHtml(renderTable(columns, body))}</pre>`;
  });
}

/** Split a list into groups that each fit in one message. */
export function chunkRows<T>(items: T[], size: number = DIGEST_ROWS_PER_MESSAGE): T[][] {
  const groups: T[][] = [];
  for (let index = 0; index < items.length; index += size) groups.push(items.slice(index, index + size));
  return groups;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

// ---------------------------------------------------------------- approvals

export type ApprovalItem = {
  id: string;
  question: string;
  closesAtMs: number;
  /** "review": the owner must promote the generated candidate first. "approve": it is ready to approve. */
  stage: "review" | "approve";
  /** When the market was generated or submitted. */
  createdMs: number;
};

const APPROVAL_COLUMNS: TableColumn[] = [
  { header: "#", width: 2 },
  { header: "Step", width: 7 },
  { header: "Approve before", width: 14 },
  { header: "Market", width: 24 },
];

function approvalRows(items: ApprovalItem[]): string[][] {
  return items.map((item, index) => [
    String(index + 1),
    item.stage === "review" ? "Review" : "Approve",
    formatShortLagos(approveByMs(item.closesAtMs)),
    item.question,
  ]);
}

/** Decide whether a batch of new items is ready to send: the batch has gone quiet, or has waited long enough. */
export function digestReady(items: Array<{ createdMs: number }>, now: number): boolean {
  if (items.length === 0) return false;
  const newest = Math.max(...items.map((item) => item.createdMs));
  const oldest = Math.min(...items.map((item) => item.createdMs));
  return now - newest >= DIGEST_QUIET_PERIOD_MS || now - oldest >= DIGEST_MAX_WAIT_MS;
}

export function buildApprovalDigest(items: ApprovalItem[]): string {
  return [
    `<b>📋 ${items.length} new ${plural(items.length, "market needs", "markets need")} your action</b>`,
    "Please act now. At the latest, act before the time shown, so people have at least 3 hours to stake.",
    "",
    tableBlock(APPROVAL_COLUMNS, approvalRows(items)),
    "Open Admin to review and approve. Times are Lagos time.",
    ...approvalTagLines(items),
  ].join("\n");
}

export function buildApprovalReminder(items: ApprovalItem[]): string {
  return [
    `<b>⏰ ${items.length} ${plural(items.length, "market is", "markets are")} still waiting, and the deadline is under an hour away</b>`,
    "",
    tableBlock(APPROVAL_COLUMNS, approvalRows(items)),
    "Open Admin to review and approve. Times are Lagos time.",
    ...approvalTagLines(items),
  ].join("\n");
}

// --------------------------------------------------------------- validators

const COMPARISON_SYMBOLS: Record<string, string> = { ABOVE: ">", AT_LEAST: "≥", BELOW: "<", EQUALS: "=" };

function formatPlainNumber(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(value);
}

export type VoteItem = {
  marketId: string;
  /** Exact chain and market-manager scope; market IDs are not globally unique. */
  chainId?: number;
  managerAddress?: string;
  question: string;
  outcome: string;
  observedValue: number;
  targetValue: number;
  comparison: string;
  provider: string;
  voteByMs: number;
};

export function buildVoteDigest(items: VoteItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Outcome", width: 7 },
    { header: "Value", width: 15 },
    { header: "Vote before", width: 12 },
    { header: "Market", width: 16 },
  ];
  const rows = items.map((item) => [
    `#${item.marketId}`,
    item.outcome,
    `${formatPlainNumber(item.observedValue)} ${COMPARISON_SYMBOLS[item.comparison] ?? item.comparison} ${formatPlainNumber(item.targetValue)}`,
    formatShortLagos(item.voteByMs),
    item.question,
  ]);
  const sources = [...new Set(items.map((item) => item.provider).filter(Boolean))];
  // IDs are only unique within a chain + manager. Include that exact scope in the alert
  // so validators can select the correct deployment instead of opening the wrong dashboard.
  const scopes = [...new Map(items
    .filter((item) => Number.isSafeInteger(item.chainId) && (item.chainId ?? 0) > 0 && /^0x[0-9a-fA-F]{40}$/.test(item.managerAddress ?? ""))
    .map((item) => {
      const manager = item.managerAddress!;
      const shortManager = `${manager.slice(0, 10)}…${manager.slice(-6)}`;
      return [`${item.chainId}:${manager.toLowerCase()}`, `Chain ID ${item.chainId} · manager ${shortManager}`] as const;
    }))].map(([, label]) => label);
  return withMentions([
    `<b>🗳️ ${items.length} ${plural(items.length, "market needs", "markets need")} your vote</b>`,
    "Open the Validators page now, check the evidence and approve the outcome shown. At the latest, vote before the time shown.",
    ...scopes.map((scope) => `Target deployment: ${escapeHtml(scope)}`),
    "",
    tableBlock(columns, rows),
    sources.length ? `Sources: ${escapeHtml(sources.join(", "))}.` : "",
    `${votesRule()} Vote before the deadline, or the market becomes refundable. Times are Lagos time.`,
  ].filter((line, index, all) => line !== "" || index < all.length - 1), "Validators", getMentionGroups().validators);
}

export type DecideItem = { marketId: string; question: string; voteByMs: number; officialUrl?: string | null };

/**
 * The official page validators read a validator-decided market from (owner, 22 Dec 2026: every such vote message
 * carries the link, e.g. NBS, the CBN or Forbes real-time). Only a plain https address is passed on.
 */
export function officialSourceUrl(query: unknown): string | null {
  const value = query && typeof query === "object" ? (query as { officialUrl?: unknown }).officialUrl : undefined;
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Markets that no data provider reads (human-validation, official-release): they are under Review & vote with no
 * prepared result, so the validators decide them from the official source named in the market.
 */
export function buildDecideDigest(items: DecideItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Vote before", width: 12 },
    { header: "Market", width: 26 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, formatShortLagos(item.voteByMs), item.question]);
  const links = items.flatMap((item) => item.officialUrl
    ? [`#${escapeHtml(item.marketId)}: <a href="${escapeHtml(item.officialUrl)}">check the official source</a>`]
    : []);
  return withMentions([
    `<b>🗳️ ${items.length} ${plural(items.length, "market needs", "markets need")} your decision</b>`,
    "No data provider covers these. Open Review &amp; vote on the Validators page, check the official source named in each market and vote.",
    "",
    tableBlock(columns, rows),
    ...(links.length > 0 ? ["", ...links] : []),
    `${votesRule()} Vote before the deadline, or the market becomes refundable. Times are Lagos time.`,
  ], "Validators", getMentionGroups().validators);
}

/** Markets V5 and V6 use Asset Oracle Verify: three matching votes from five configured validator seats. */
export function votesRule(_network: string = NETWORK.name): string {
  return "Every market needs three matching votes from the five configured Verify validators.";
}

export type VoteReminderItem = { marketId: string; question: string; voteByMs: number };

export function buildVoteReminder(items: VoteReminderItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Vote before", width: 12 },
    { header: "Market", width: 30 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, formatShortLagos(item.voteByMs), item.question]);
  return withMentions([
    `<b>⏰ ${items.length} ${plural(items.length, "market still needs", "markets still need")} votes, and the deadline is under an hour away</b>`,
    "",
    tableBlock(columns, rows),
    `${votesRule()} Otherwise the market becomes refundable. Times are Lagos time.`,
  ], "Validators", getMentionGroups().validators);
}

// -------------------------------------------------------------- disputes

/**
 * decideByMs is the contract's deadline (7 days after the dispute); targetMs is the team's own target, 48 hours after the
 * dispute was filed (deep audit D2), so a slow review never turns into a free refund.
 */
export type DisputeItem = { marketId: string; question: string; decideByMs: number; targetMs?: number };

/** A staker disputed a result: validators should decide within 48 hours, and must before the 7-day deadline. */
export function buildDisputeDigest(items: DisputeItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Decide by", width: 12 },
    { header: "Deadline", width: 12 },
    { header: "Market", width: 30 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, formatShortLagos(item.targetMs ?? item.decideByMs), formatShortLagos(item.decideByMs), item.question]);
  return withMentions([
    `<b>⚖️ ${items.length} ${plural(items.length, "result was", "results were")} disputed</b>`,
    "",
    tableBlock(columns, rows),
    "Open the Validators page, check the staker's evidence and vote again. Please decide within 48 hours (Decide by). Three matching votes out of five must agree before the Deadline, or every staker is refunded and the disputer gets the deposit back. Times are Lagos time.",
  ], "Validators", getMentionGroups().validators);
}

/** Halfway to the 48-hour target and still undecided. */
export function buildDisputeReminder(items: DisputeItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Decide by", width: 12 },
    { header: "Market", width: 30 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, formatShortLagos(item.targetMs ?? item.decideByMs), item.question]);
  return withMentions([
    `<b>⏰ ${items.length} ${plural(items.length, "dispute is", "disputes are")} still waiting for votes</b>`,
    "",
    tableBlock(columns, rows),
    "Half of the 48 hours has passed. Open the Validators page and vote. Times are Lagos time.",
  ], "Validators", getMentionGroups().validators);
}

/** Past the 48-hour target and still undecided: the owner is told, since a timeout refunds everyone. */
export function buildDisputeOverdueDigest(items: DisputeItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Deadline", width: 12 },
    { header: "Market", width: 30 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, formatShortLagos(item.decideByMs), item.question]);
  return withMentions([
    `<b>🚨 ${items.length} ${plural(items.length, "dispute has", "disputes have")} gone past the 48-hour target</b>`,
    "",
    tableBlock(columns, rows),
    "The validators haven't decided yet. If they don't by the Deadline, the market ends INVALID, every staker is refunded and the disputer gets the deposit back, whoever was right. Please chase the validators. Times are Lagos time.",
  ], "Owner", getMentionGroups().owners);
}

// ------------------------------------------------- result vs evidence

export type ResultMismatchItem = {
  marketId: string;
  question: string;
  onchainOutcome: "YES" | "NO" | "INVALID";
  evidenceOutcome: "YES" | "NO";
  disputeByMs: number;
};

const ONCHAIN_OUTCOMES = { 1: "YES", 2: "NO", 3: "INVALID" } as const;

/**
 * The on-chain result (contract Outcome: 1 YES, 2 NO, 3 INVALID) when it differs from the outcome the
 * prepared evidence points to, otherwise null. INVALID always counts as different: the evidence
 * pointed to a real result.
 */
export function onchainResultMismatch(onchainOutcome: number, evidenceOutcome: "YES" | "NO"): "YES" | "NO" | "INVALID" | null {
  const onchain = ONCHAIN_OUTCOMES[onchainOutcome as 1 | 2 | 3];
  if (!onchain) return null; // UNRESOLVED: nothing to compare yet.
  return onchain === evidenceOutcome ? null : onchain;
}

/** A result was recorded on-chain that disagrees with the prepared evidence, while it can still be disputed. */
export function buildResultMismatchDigest(items: ResultMismatchItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "On-chain", width: 8 },
    { header: "Evidence", width: 8 },
    { header: "Dispute by", width: 12 },
    { header: "Market", width: 30 },
  ];
  const rows = items.map((item) => [
    `#${item.marketId}`, item.onchainOutcome, item.evidenceOutcome, formatShortLagos(item.disputeByMs), item.question,
  ]);
  return withMentions([
    `<b>🚨 ${items.length} on-chain ${plural(items.length, "result disagrees", "results disagree")} with the evidence</b>`,
    "",
    tableBlock(columns, rows),
    "Check the verification page now. If the result is wrong, a staker must dispute it before the time shown, or it pays out as recorded. If it is right, the evidence needs a look. Times are Lagos time.",
  ], "Owner", getMentionGroups().owners);
}

// ----------------------------------------------------------------- owner

/** Owner tag line for messages built elsewhere. */
export function ownerTagLine(): string {
  return mentionLine("Owner", getMentionGroups().owners);
}

// ------------------------------------------------------------ lifecycle log

export type PublishedItem = { marketId: string; question: string; closesAtMs: number };

export function buildPublishedDigest(items: PublishedItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Closes", width: 12 },
    { header: "Market", width: 30 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, formatShortLagos(item.closesAtMs), item.question]);
  return [
    `<b>📈 ${items.length} ${plural(items.length, "market is", "markets are")} live</b>`,
    "",
    tableBlock(columns, rows),
    "Staking is open until each close time. Times are Lagos time.",
  ].join("\n");
}

export type FinalizedItem = { marketId: string; question: string; outcome: string };

export function buildFinalizedDigest(items: FinalizedItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Result", width: 7 },
    { header: "Market", width: 30 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, item.outcome, item.question]);
  return [
    `<b>✅ ${items.length} ${plural(items.length, "market", "markets")} finalized</b>`,
    "",
    tableBlock(columns, rows),
    "Payouts are being processed automatically.",
  ].join("\n");
}

export type RefundableItem = { marketId: string; question: string };

export function buildRefundableDigest(items: RefundableItem[]): string {
  const columns: TableColumn[] = [
    { header: "ID", width: 4 },
    { header: "Market", width: 36 },
  ];
  const rows = items.map((item) => [`#${item.marketId}`, item.question]);
  return [
    `<b>⚠️ ${items.length} ${plural(items.length, "market is", "markets are")} now refundable</b>`,
    "",
    tableBlock(columns, rows),
    "Validators did not reach consensus in time. Participants can claim their stakes back.",
  ].join("\n");
}

export type ExpiredItem = { question: string };

export function buildExpiredDigest(items: ExpiredItem[]): string {
  const columns: TableColumn[] = [
    { header: "#", width: 2 },
    { header: "Market", width: 40 },
  ];
  const rows = items.map((item, index) => [String(index + 1), item.question]);
  return [
    `<b>🚫 ${items.length} approved ${plural(items.length, "market was", "markets were")} not published</b>`,
    "",
    tableBlock(columns, rows),
    "Each one closed before the bot could publish it. Create a new market with a later closing time if you still want it.",
  ].join("\n");
}
