#!/usr/bin/env node
// Sends docs/WHATS-LEFT.md to the owner's Telegram admin group as one table: S/N and Task, one row per task, numbered
// straight through, with each section as a heading row. Long lists are split into several messages (Telegram's limit).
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

export function buildMessages(rows, dateLabel, limit = 3800) {
  const width = Math.max(3, ...rows.map((row) => row.serial.length));
  const header = `${"S/N".padEnd(width)} │ Task\n${"─".repeat(width)}─┼─${"─".repeat(30)}`;
  const line = (row) => row.heading
    ? `${" ".repeat(width)} │ ▸ ${row.task}`
    : `${row.serial.padStart(width)} │ ${row.task}`;
  const title = `📋 <b>Asset Oracle: still to do</b> (${escapeHtml(dateLabel)})`;
  const messages = [];
  let current = [];
  const wrap = (lines, part) => `${title}${part ? ` · part ${part}` : ""}\n<pre>${escapeHtml(`${header}\n${lines.join("\n")}`)}</pre>`;
  for (const row of rows) {
    const next = [...current, line(row)];
    if (wrap(next, messages.length + 1).length > limit && current.length) {
      messages.push(current);
      current = [line(row)];
    } else current = next;
  }
  if (current.length) messages.push(current);
  return messages.map((lines, index) => wrap(lines, messages.length > 1 ? index + 1 : 0));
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
