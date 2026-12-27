/**
 * Reconciling a market publication the bot already sent (27 Dec 2026).
 *
 * A publication attempt that recorded a transaction hash used to be checked by reading every market on the contract
 * first (one getMarket call each, one after another). On testnet that is more than 2,400 reads, so one attempt whose
 * transaction never confirmed made every lifecycle run hit its 540-second limit before it published, closed or paid
 * out anything (27 Dec 2026, from 06:38 UTC). The recorded transaction says far more, far more cheaply: its receipt
 * holds the MarketCreated event, or shows it reverted, or shows it never made it into a block.
 */

/** What the chain says about a recorded publication transaction. */
export type RecordedTransactionState = {
  /** success / reverted: mined; missing: the node has no receipt; unknown: the RPC call itself failed. */
  receipt: "success" | "reverted" | "missing" | "unknown";
  /** known: the node still has the transaction (mined or waiting); missing: it has never heard of it; unknown: RPC error. */
  transaction: "known" | "missing" | "unknown";
  /** True only when the bot wallet's pending nonce equals its mined nonce (nothing of ours waiting). */
  walletIdle: boolean;
};

export type RecordedPublicationAction =
  /** Mined and succeeded: read the market id from the receipt's MarketCreated event. */
  | "recover-from-receipt"
  /** Mined and reverted: close the attempt and publish afresh. */
  | "mark-reverted"
  /** Never mined, the node has dropped it and nothing of ours is waiting: close the attempt and publish afresh. */
  | "mark-dropped"
  /** Still waiting, or the RPC could not say: leave it for the next run, never send a duplicate. */
  | "wait";

/**
 * The safe next step for an attempt that recorded a transaction hash. A fresh publication is allowed only when the
 * chain shows the old transaction can no longer create a market: it reverted, or the node has neither a receipt nor
 * the transaction and the bot wallet has nothing pending. Any RPC doubt means wait.
 */
export function recordedPublicationAction(state: RecordedTransactionState): RecordedPublicationAction {
  if (state.receipt === "success") return "recover-from-receipt";
  if (state.receipt === "reverted") return "mark-reverted";
  if (state.receipt === "missing" && state.transaction === "missing" && state.walletIdle) return "mark-dropped";
  return "wait";
}

/** viem throws these when the node answered "not found" (not when the call itself failed). */
export function isNotFoundError(error: unknown, name: "TransactionReceiptNotFoundError" | "TransactionNotFoundError"): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current instanceof Error && current.name === name) return true;
    current = current instanceof Error ? (current as Error & { cause?: unknown }).cause : undefined;
  }
  return false;
}

/**
 * Reads ids 1..count with up to `concurrency` reads at a time, results in id order. The full scan is still needed for
 * an attempt that never recorded a hash; done one read at a time it took minutes on testnet.
 */
export async function readAllInBatches<T>(count: number, read: (id: number) => Promise<T>, concurrency = 20): Promise<T[]> {
  const size = Math.max(1, Math.floor(concurrency));
  const rows: T[] = [];
  for (let start = 1; start <= count; start += size) {
    const ids: number[] = [];
    for (let id = start; id < start + size && id <= count; id++) ids.push(id);
    rows.push(...await Promise.all(ids.map(read)));
  }
  return rows;
}
