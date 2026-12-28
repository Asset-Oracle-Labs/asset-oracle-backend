export function buildMarketScanIds(totalMarkets: number, startId: number, limit: number): number[] {
  if (!Number.isSafeInteger(totalMarkets) || totalMarkets <= 0) return [];
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  const normalizedStart = Number.isSafeInteger(startId) && startId >= 1
    ? ((startId - 1) % totalMarkets) + 1
    : 1;
  const count = Math.min(totalMarkets, limit);
  return Array.from({ length: count }, (_, offset) => ((normalizedStart - 1 + offset) % totalMarkets) + 1);
}

export function orderMarketIdsFromCursor(marketIds: number[], cursorId: number, totalMarkets: number): number[] {
  if (marketIds.length === 0 || totalMarkets <= 0) return [];
  const normalizedCursor = Number.isSafeInteger(cursorId) && cursorId >= 1
    ? ((cursorId - 1) % totalMarkets) + 1
    : 1;
  return [...marketIds].sort((a, b) => {
    const distanceA = (a - normalizedCursor + totalMarkets) % totalMarkets;
    const distanceB = (b - normalizedCursor + totalMarkets) % totalMarkets;
    return distanceA - distanceB;
  });
}

export function nextMarketCursor(processedId: number, totalMarkets: number): number {
  if (!Number.isSafeInteger(totalMarkets) || totalMarkets <= 0) return 1;
  return processedId >= totalMarkets ? 1 : processedId + 1;
}

/**
 * Gas for a close/finalize batch. The contract runs each market inside try/catch, so the node's estimate can be just
 * enough for the batch to succeed while a market inside runs out of gas and is skipped. Double the estimate, plus
 * 400,000 per market, capped at 10,000,000.
 */
export function batchGasLimit(estimate: bigint, markets: number): bigint {
  const limit = estimate * 2n + 400_000n * BigInt(Math.max(1, markets));
  return limit > 10_000_000n ? 10_000_000n : limit;
}

/**
 * How long one run may spend reading markets one by one (28 Dec 2026). The lifecycle job is stopped after 540 s, and
 * its saved place (next_market_id) moved only once all 500 markets were read, so when slow chain reads made 500 take
 * longer than that, every run read the same 500 again and nothing after the loop (closing, finalising, alerts) ran.
 * Reading stops at this budget and the next run starts where this one stopped. LIFECYCLE_SCAN_BUDGET_SECONDS
 * changes it (60 to 480 s).
 */
export function marketScanBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.LIFECYCLE_SCAN_BUDGET_SECONDS?.trim());
  const seconds = Number.isFinite(raw) && raw > 0 ? Math.min(480, Math.max(60, Math.floor(raw))) : 300;
  return seconds * 1000;
}

/** Where the next run starts: the first market this run did not reach, or the one after its last when it read them all. */
export function cursorAfterScan(scanIds: readonly number[], stoppedAtId: number | null, totalMarkets: number): number {
  if (stoppedAtId !== null) return stoppedAtId;
  return nextMarketCursor(scanIds[scanIds.length - 1], totalMarkets);
}

/**
 * Markets whose close time passed recently are read first in each run (28 Dec 2026). The scan walks every market in a
 * loop, about 350 a run, so with 2,600 markets a due market could wait close to an hour before the loop reached it and
 * it was closed. Overdue markets (from the database, see overdueMarketIds) now go first; the rest keeps its order
 * without them, so none is read twice in one run. Ids outside 1..totalMarkets are left out.
 */
export function withOverdueFirst(overdueIds: readonly number[], orderedIds: readonly number[], totalMarkets: number): { ids: number[]; overdueCount: number } {
  const seen = new Set<number>();
  const overdue: number[] = [];
  for (const id of overdueIds) {
    if (!Number.isSafeInteger(id) || id < 1 || id > totalMarkets || seen.has(id)) continue;
    seen.add(id);
    overdue.push(id);
  }
  return { ids: [...overdue, ...orderedIds.filter((id) => !seen.has(id))], overdueCount: overdue.length };
}

/**
 * Where the loop's place is saved when the time budget stops it at position `index` of withOverdueFirst's list. A stop
 * among the overdue markets means none of the loop's own markets was read, so the place stays where this run began.
 */
export function scanStopId(ids: readonly number[], index: number, overdueCount: number, scanIds: readonly number[]): number | null {
  if (index >= overdueCount) return ids[index] ?? null;
  return scanIds[0] ?? null;
}
