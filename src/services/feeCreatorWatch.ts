import { getAddress, parseAbiItem, type Address } from "viem";
import { database } from "../config/database.js";
import { adminCard, shortAddress } from "./adminMessages.js";
import { sendDigestOnce } from "./botAlerts.js";

/**
 * Security audit 12 Dec 2026, finding 3: the bot holds MARKET_CREATOR_ROLE, and that role can name the fee creator
 * (20% of a market's trading fee) of any new market before its first stake. A stolen bot key could quietly name
 * itself. This watch reads every FeeCreatorSet event on the Markets contract and tells the owner's admin group about
 * any creator that is not the expected one:
 *  - the market was published from a person's proposal, and the creator is that proposal's wallet: expected;
 *  - anything else (an unknown market, a generated market, a proposal with no wallet, or another address): unexpected.
 * The bot's own setFeeCreator call also skips quietly when a creator is already set, so a front-run is caught here.
 * Read-only: it never sends a transaction and never blocks the lifecycle job.
 */

export const feeCreatorSetEvent = parseAbiItem("event FeeCreatorSet(uint256 indexed marketId, address indexed creator)");

const BATCH_BLOCKS = 2_000n;
const BATCHES_PER_RUN = 25;
const CONFIRMATIONS = 3n;
/** First run with no cursor: look this far back, so recent markets are checked too. */
const FIRST_RUN_LOOKBACK_BLOCKS = 100_000n;
/** Findings are re-offered to the digest for this long, so a Telegram outage does not lose an alert. */
const RESEND_WINDOW_DAYS = 14;

export type ExpectedCreator = { origin: "MANUAL" | "AUTOMATED"; walletAddress: string | null };
export type FeeCreatorEvent = { marketId: string; creator: string; txHash: string; blockNumber: string };
export type UnexpectedCreator = FeeCreatorEvent & { expected: string | null; reason: string };

/** Pure: why this creator is unexpected, or null when it matches the proposal's wallet. */
export function unexpectedCreatorReason(creator: string, expected: ExpectedCreator | null): string | null {
  if (!expected) return "Market not published by the bot";
  if (expected.origin === "AUTOMATED") return "Generated market, no creator due";
  const wallet = expected.walletAddress?.trim() ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return "Proposal has no wallet";
  if (getAddress(wallet) !== getAddress(creator)) return "Not the proposer's wallet";
  return null;
}

/** Pure: the events whose creator is unexpected. */
export function findUnexpectedCreators(
  events: readonly FeeCreatorEvent[],
  expectedByMarket: ReadonlyMap<string, ExpectedCreator>,
): UnexpectedCreator[] {
  const out: UnexpectedCreator[] = [];
  for (const event of events) {
    const expected = expectedByMarket.get(event.marketId) ?? null;
    const reason = unexpectedCreatorReason(event.creator, expected);
    if (reason) out.push({ ...event, expected: expected?.walletAddress ?? null, reason });
  }
  return out;
}

/** Pure: the admin alert for one group of unexpected creators. */
export function buildUnexpectedCreatorAlert(items: readonly UnexpectedCreator[], explorerUrl: string): string {
  const many = items.length > 1;
  return adminCard({
    icon: "🚨",
    title: many ? `${items.length} markets got a creator the bot didn't expect` : `Market ${items[0].marketId} got a creator the bot didn't expect`,
    lines: [
      "This wallet now takes 20% of the market's trading fee. If you didn't set it, the bot key may be stolen.",
      !many ? `Transaction: ${explorerUrl.replace(/\/$/, "")}/tx/${items[0].txHash}` : null,
    ],
    table: {
      columns: [
        { header: "Market", width: 7 },
        { header: "Creator", width: 13 },
        { header: "Expected", width: 13 },
        { header: "Why", width: 22 },
      ],
      rows: items.map((item) => [item.marketId, shortAddress(item.creator), item.expected ? shortAddress(item.expected) : "none", item.reason]),
    },
    action: "Check the transaction. If it wasn't you, pause new markets and replace the bot key.",
  });
}

let tablesReady: Promise<void> | null = null;
function ensureTables(): Promise<void> {
  tablesReady ??= (async () => {
    await database.query(`CREATE TABLE IF NOT EXISTS fee_creator_watch_cursors (
      chain_id INTEGER NOT NULL, manager_address TEXT NOT NULL, last_scanned_block BIGINT NOT NULL,
      PRIMARY KEY (chain_id, manager_address))`);
    await database.query(`CREATE TABLE IF NOT EXISTS fee_creator_findings (
      chain_id INTEGER NOT NULL, manager_address TEXT NOT NULL, market_id TEXT NOT NULL,
      creator TEXT NOT NULL, expected TEXT, reason TEXT NOT NULL, tx_hash TEXT NOT NULL, block_number BIGINT NOT NULL,
      found_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (chain_id, manager_address, market_id))`);
    // Row-level security on with no policies, like every other table: only the backend (table owner) reads these.
    for (const table of ["fee_creator_watch_cursors", "fee_creator_findings"]) {
      await database.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`).catch((error) => {
        console.warn(`Could not turn on row-level security for ${table}:`, error instanceof Error ? error.message : "unknown error");
      });
    }
  })().catch((error) => { tablesReady = null; throw error; });
  return tablesReady;
}

/** The proposal behind each market on this chain's contract, from the bot's own publication records. */
async function expectedCreators(chainId: number, manager: string, marketIds: readonly string[]): Promise<Map<string, ExpectedCreator>> {
  const map = new Map<string, ExpectedCreator>();
  if (marketIds.length === 0) return map;
  const rows = await database.query<{ market_id: string; origin: "MANUAL" | "AUTOMATED"; wallet: string | null }>(
    `SELECT c.market_id, p.origin, p."walletAddress" AS wallet
       FROM market_chain_publications c JOIN market_proposals p ON p.id = c.proposal_id
      WHERE c.chain_id = $1 AND lower(c.manager_address) = $2 AND c.market_id = ANY($3::text[])
     UNION ALL
     SELECT p.onchain_market_id, p.origin, p."walletAddress"
       FROM market_proposals p
      WHERE p.onchain_chain_id = $1 AND lower(p.onchain_manager_address) = $2 AND p.onchain_market_id = ANY($3::text[])`,
    [chainId, manager, marketIds],
  );
  for (const row of rows.rows) map.set(String(row.market_id), { origin: row.origin, walletAddress: row.wallet });
  return map;
}

type LogReader = {
  getBlockNumber: () => Promise<bigint>;
  getLogs: (args: { address: Address; event: typeof feeCreatorSetEvent; fromBlock: bigint; toBlock: bigint }) => Promise<ReadonlyArray<{
    args: { marketId?: bigint; creator?: Address };
    transactionHash: string | null;
    blockNumber: bigint | null;
  }>>;
};

/**
 * Scans new FeeCreatorSet events (up to 25 × 2,000 blocks a run), records unexpected creators, and alerts the admin
 * group once per market. Never throws.
 */
export async function runFeeCreatorWatch(input: {
  publicClient: LogReader;
  chainId: number;
  manager: Address;
  explorerUrl: string;
  /** Alert key and label scoping for this chain (lifecycleChainScope). */
  scopeKey: (key: string) => string;
  scopeLabel: (html: string) => string;
  /** First run only: where to start, when this chain's manager deployment block is known. */
  startBlock?: bigint | null;
}): Promise<void> {
  const manager = input.manager.toLowerCase();
  try {
    await ensureTables();
    const head = (await input.publicClient.getBlockNumber()) - CONFIRMATIONS;
    if (head < 0n) return;
    const lookback = head > FIRST_RUN_LOOKBACK_BLOCKS ? head - FIRST_RUN_LOOKBACK_BLOCKS : 0n;
    const firstFrom = input.startBlock && input.startBlock > lookback ? input.startBlock : lookback;
    await database.query(
      "INSERT INTO fee_creator_watch_cursors (chain_id, manager_address, last_scanned_block) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [input.chainId, manager, (firstFrom > 0n ? firstFrom - 1n : 0n).toString()],
    );
    for (let batch = 0; batch < BATCHES_PER_RUN; batch += 1) {
      const cursor = await database.query<{ last_scanned_block: string }>(
        "SELECT last_scanned_block FROM fee_creator_watch_cursors WHERE chain_id = $1 AND manager_address = $2", [input.chainId, manager]);
      const from = BigInt(cursor.rows[0].last_scanned_block) + 1n;
      if (from > head) break;
      const to = from + BATCH_BLOCKS - 1n < head ? from + BATCH_BLOCKS - 1n : head;
      const logs = await input.publicClient.getLogs({ address: input.manager, event: feeCreatorSetEvent, fromBlock: from, toBlock: to });
      const events: FeeCreatorEvent[] = logs
        .filter((log) => log.args.marketId !== undefined && log.args.creator)
        .map((log) => ({
          marketId: log.args.marketId!.toString(),
          creator: getAddress(log.args.creator!),
          txHash: (log.transactionHash ?? "").toLowerCase(),
          blockNumber: (log.blockNumber ?? to).toString(),
        }));
      const unexpected = findUnexpectedCreators(events, await expectedCreators(input.chainId, manager, events.map((event) => event.marketId)));
      for (const item of unexpected) {
        console.error(`Market ${item.marketId}: fee creator ${item.creator} is unexpected (${item.reason}); tx ${item.txHash}.`);
        await database.query(
          `INSERT INTO fee_creator_findings (chain_id, manager_address, market_id, creator, expected, reason, tx_hash, block_number)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
          [input.chainId, manager, item.marketId, item.creator, item.expected, item.reason, item.txHash, item.blockNumber],
        );
      }
      await database.query(
        "UPDATE fee_creator_watch_cursors SET last_scanned_block = $3 WHERE chain_id = $1 AND manager_address = $2",
        [input.chainId, manager, to.toString()],
      );
    }
  } catch (error) {
    console.error("Fee creator watch could not scan:", error instanceof Error ? error.message : "Unknown error");
  }
  // Alert (or retry an alert that Telegram did not take last time) for every recent finding not yet announced.
  try {
    const findings = await database.query<{ market_id: string; creator: string; expected: string | null; reason: string; tx_hash: string; block_number: string }>(
      `SELECT market_id, creator, expected, reason, tx_hash, block_number::text FROM fee_creator_findings
        WHERE chain_id = $1 AND manager_address = $2 AND found_at > NOW() - make_interval(days => $3::int)
        ORDER BY block_number, market_id`,
      [input.chainId, manager, RESEND_WINDOW_DAYS],
    );
    const items: UnexpectedCreator[] = findings.rows.map((row) => ({
      marketId: row.market_id, creator: row.creator, expected: row.expected, reason: row.reason, txHash: row.tx_hash, blockNumber: row.block_number,
    }));
    await sendDigestOnce(
      items,
      (item) => input.scopeKey(`unexpected-fee-creator:${item.marketId}`),
      (group) => input.scopeLabel(buildUnexpectedCreatorAlert(group, input.explorerUrl)),
      "admin",
    );
  } catch (error) {
    console.error("Fee creator watch could not send its alert:", error instanceof Error ? error.message : "Unknown error");
  }
}
