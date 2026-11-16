import { escapeHtml, renderTable, type TableColumn } from "./botDigests.js";

export type EvidenceMissedItem = { question: string };

/** Sent when the bot has stopped trying and no evidence is stored, so the admin must collect it. */
export function buildEvidenceMissedDigest(items: EvidenceMissedItem[]): string {
  const columns: TableColumn[] = [
    { header: "#", width: 2 },
    { header: "Market", width: 40 },
  ];
  const rows = items.map((item, index) => [String(index + 1), item.question]);
  const noun = items.length === 1 ? "market needs" : "markets need";
  return [
    `<b>🛠 ${items.length} ${noun} you to collect provider evidence</b>`,
    "",
    `<pre>${escapeHtml(renderTable(columns, rows))}</pre>`,
    "The bot tried and could not collect these. Open Admin → Provider evidence and press “Collect evidence”.",
  ].join("\n");
}
