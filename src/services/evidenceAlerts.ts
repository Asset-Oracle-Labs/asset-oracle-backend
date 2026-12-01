import { tableBlock, type TableColumn } from "./botDigests.js";

export type EvidenceAlertItem = { question: string };

function table(items: EvidenceAlertItem[]): string {
  const columns: TableColumn[] = [
    { header: "#", width: 2 },
    { header: "Market", width: 40 },
  ];
  const rows = items.map((item, index) => [String(index + 1), item.question]);
  return tableBlock(columns, rows);
}

const noun = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** Sent when the bot has collected evidence: validators can start reviewing it. */
export function buildEvidenceCollectedDigest(items: EvidenceAlertItem[]): string {
  return [
    `<b>✅ Provider evidence collected for ${items.length} ${noun(items.length, "market", "markets")}</b>`,
    "",
    table(items),
    "Validators can now review it under Provider evidence.",
  ].join("\n");
}

/** Sent when the bot collected evidence with a real outcome and approved it itself. */
export function buildEvidenceApprovedDigest(items: EvidenceAlertItem[]): string {
  return [
    `<b>✅ Provider evidence approved by the bot for ${items.length} ${noun(items.length, "market", "markets")}</b>`,
    "",
    table(items),
    "No validator action is needed for the evidence. The vote table follows once the result is prepared.",
  ].join("\n");
}

/** Sent when the bot's window has ended and no evidence is stored: the owner collects, validators research by hand. */
export function buildEvidenceMissedDigest(items: EvidenceAlertItem[]): string {
  return [
    `<b>🛠 The bot could not collect provider evidence for ${items.length} ${noun(items.length, "market", "markets")}</b>`,
    "",
    table(items),
    "Owner: open Admin → Provider evidence → To collect and press “Collect evidence”.",
    "Validators: please research these by hand and use your findings for the vote.",
  ].join("\n");
}

/** Sent when the provider still has no usable result after a market's time: validators research by hand. */
export function buildManualCheckDigest(items: EvidenceAlertItem[]): string {
  return [
    `<b>🔎 No provider result yet for ${items.length} ${noun(items.length, "market", "markets")}</b>`,
    "",
    table(items),
    "Validators: please research these by hand and vote from your own findings. The bot keeps trying and will post the vote table if a result arrives.",
  ].join("\n");
}

/** "Up or down since it opened" markets whose value did not change at all: the validators refund them (INVALID). */
export function buildUnchangedRefundDigest(items: Array<EvidenceAlertItem & { value: number }>): string {
  return [
    `<b>↔️ No change: refund ${items.length} ${noun(items.length, "market", "markets")}</b>`,
    "",
    table(items.map((item) => ({ question: `${item.question} (value still ${item.value})` }))),
    "The value is exactly what it was when these markets opened, so neither YES nor NO happened. Validators: please vote INVALID, which refunds every stake with no fee.",
  ].join("\n");
}
