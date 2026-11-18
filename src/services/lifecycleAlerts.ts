import { ownerTagLine, tableBlock, type TableColumn } from "./botDigests.js";

export type ClosedItem = { marketId: string; question: string };
export type CouldNotItem = { action: "close" | "finalize"; marketId: string; question: string };

const columns: TableColumn[] = [
  { header: "ID", width: 4 },
  { header: "Market", width: 36 },
];
const noun = (count: number, one: string, many: string) => (count === 1 ? one : many);

function block(items: Array<{ marketId: string; question: string }>): string {
  const rows = items.map((item) => [`#${item.marketId}`, item.question]);
  return tableBlock(columns, rows);
}

/** Sent when the bot closed markets whose time ended. */
export function buildClosedDigest(items: ClosedItem[]): string {
  return [
    `<b>🔒 ${items.length} ${noun(items.length, "market was", "markets were")} closed by the bot</b>`,
    "",
    block(items),
    "Validators will be asked to vote once the provider result is ready.",
  ].join("\n");
}

/** Sent when the bot could not close or finalize a market: validators do it by hand. */
export function buildCouldNotDigest(items: CouldNotItem[]): string {
  const action = items[0]?.action ?? "close";
  const verb = action === "close" ? "close" : "finalize";
  return [
    `<b>⚠️ The bot could not ${verb} ${items.length} ${noun(items.length, "market", "markets")}</b>`,
    "",
    block(items),
    `Anyone can ${verb} ${noun(items.length, "it", "them")} from the Validator page, and the bot will keep trying. Owner: please check the bot wallet's gas and the RPC.`,
    ownerTagLine(),
  ].filter(Boolean).join("\n");
}

/** One plain message when unanswered change requests were closed. */
export function buildChangeExpiryMessage(closedFree: number, refunded: number): string {
  const total = closedFree + refunded;
  return `🧹 ${total} ${noun(total, "proposal was", "proposals were")} closed because the requested changes were not made in time.` +
    (refunded > 0 ? ` ${refunded} had the proposal fee refunded.` : "");
}
