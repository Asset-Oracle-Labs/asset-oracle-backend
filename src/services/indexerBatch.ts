/** Small pure helpers for the on-chain event indexer, kept apart so they can be tested without a database. */

/** A failing block range is halved down to this size, because many public RPCs cap how many blocks a log query may span. */
export const MIN_BATCH_SIZE = 10n;

/** A short error text with no RPC address in it (an address can hold a provider key). Pure. */
export function publicIndexerError(error: unknown): string {
  const raw = error && typeof error === "object" && "shortMessage" in error && typeof error.shortMessage === "string"
    ? error.shortMessage
    : error instanceof Error ? error.message : "Unknown error";
  return (raw.split("\n")[0] ?? "Unknown error").replace(/\b(?:https?|wss?):\/\/\S+/gi, "[rpc]").slice(0, 200);
}

/** The next block range size: halve after a failure (not below the minimum), grow back after a success. Pure. */
export function nextBatchSize(current: bigint, ok: boolean, max: bigint): bigint {
  if (ok) return current * 2n < max ? current * 2n : max;
  return current / 2n > MIN_BATCH_SIZE ? current / 2n : MIN_BATCH_SIZE;
}
