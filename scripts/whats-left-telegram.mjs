#!/usr/bin/env node
// Sends docs/WHATS-LEFT.md to the owner's Telegram admin group as one table: S/N and Task, one row per task, numbered
// straight through, with each section as a heading row, drawn like the validator tables and inside a copy block.
// Long lists are split into several messages (Telegram's limit).
// Usage: TOKEN=… CHAT=… node scripts/whats-left-telegram.mjs [--print]
import { readFileSync } from "node:fs";

const escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function buildRows(markdown) {
  const rows = [];
  let serial = 0;
  for (const raw of markdown.split("\n").slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    const item = line.match(/^\d+\.\s+(.*)$/);
    if (item) rows.push({ serial: String(++serial), task: item[1] });
    else rows.push({ serial: "", task: line, heading: true });
  }
  return rows;
}

// The same grid as the validator digests (botDigests.renderTable): +----+ rules, | columns, long tasks wrap inside
// their own row. Sent inside <pre>, so Telegram shows it as a block you can copy.
const SERIAL_WIDTH = 3;
const TASK_WIDTH = 40;

function wrap(text, width) {
  const lines = [];
  let current = "";
  for (const word of text.split(/\s+/)) {
    let rest = word;
    while (rest.length > width) { if (current) { lines.push(current); current = ""; } lines.push(rest.slice(0, width)); rest = rest.slice(width); }
    if (!rest) continue;
    if (!current) current = rest;
    else if (current.length + 1 + rest.length <= width) current = `${current} ${rest}`;
    else { lines.push(current); current = rest; }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function gridRow(serial, task) {
  const cells = [wrap(serial, SERIAL_WIDTH), wrap(task, TASK_WIDTH)];
  const height = Math.max(...cells.map((lines) => lines.length));
  return Array.from({ length: height }, (_, line) =>
    `| ${(cells[0][line] ?? "").padEnd(SERIAL_WIDTH)} | ${(cells[1][line] ?? "").padEnd(TASK_WIDTH)} |`).join("\n");
}

const RULE = `+${"-".repeat(SERIAL_WIDTH + 2)}+${"-".repeat(TASK_WIDTH + 2)}+`;

export function buildMessages(rows, dateLabel, limit = 3800) {
  const title = `📋 <b>Asset Oracle: still to do</b> (${escapeHtml(dateLabel)})`;
  const head = [RULE, gridRow("S/N", "Task"), RULE];
  const rowText = (row) => `${gridRow(row.heading ? "" : row.serial, row.heading ? `▸ ${row.task}` : row.task)}\n${RULE}`;
  const wrapMessage = (body, part) => `${title}${part ? ` · part ${part}` : ""}\n<pre>${escapeHtml([...head, ...body].join("\n"))}</pre>`;
  const messages = [];
  let current = [];
  for (const row of rows) {
    const next = [...current, rowText(row)];
    if (wrapMessage(next, messages.length + 1).length > limit && current.length) { messages.push(current); current = [rowText(row)]; }
    else current = next;
  }
  if (current.length) messages.push(current);
  return messages.map((body, index) => wrapMessage(body, messages.length > 1 ? index + 1 : 0));
}

async function main() {
  const dateLabel = new Date(Date.now() + 3_600_000).toUTCString().slice(0, 11);
  const messages = buildMessages(buildRows(readFileSync("docs/WHATS-LEFT.md", "utf8")), dateLabel);
  if (process.argv.includes("--print")) { console.log(messages.join("\n\n")); return; }
  const { TOKEN, CHAT } = process.env;
  if (!TOKEN || !CHAT) throw new Error("Telegram secrets missing");
  for (const text of messages) {
    const response = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    if (!response.ok) throw new Error(`Telegram answered HTTP ${response.status}`);
  }
  console.log(`Sent ${messages.length} message(s).`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((error) => { console.error(error.message); process.exit(1); });
