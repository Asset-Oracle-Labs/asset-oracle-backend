import { createWalletClient, defineChain, fallback, getAddress, http, isAddress, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { createEvmPublicClient, getEvmChain } from "../config/chainRegistry.js";
import { adminCard } from "./adminMessages.js";
import { notifyOnce } from "./telegramNotifier.js";
import type { RewardsTarget } from "./rewardsProgramme.js";
import { buildRewardTree, weekIdOf, weekStart } from "./rewardsRules.js";

/**
 * The rewards pot watcher (final review AUD-M7; owner's yes, 23 Dec 2026). Runs outside Render, as a scheduled GitHub
 * Action, so a break-in on the Render service that holds the poster key can't also silence it.
 *
 * Every run, for each pot: every week of the last eight that is on the pot and still inside its 24-hour cancel window
 * is checked against the database: its root must equal the root rebuilt from the stored earnings (each earner's wallet
 * and amount), and the stored week's root and total must match too. A week that fails is reported to the admin
 * Telegram group at once and on every run until it is cancelled. With POT_WATCHER_GUARDIAN_PRIVATE_KEY_<chainId> (or
 * POT_WATCHER_GUARDIAN_PRIVATE_KEY) set to the pot's guardian key, the watcher also cancels it itself; without it, the
 * owner's guardian wallet cancels by hand (cancelWeek) within the 24 hours.
 *
 * Reads only, apart from that one cancel. Give it a read-only database user.
 */

const POT_ABI = parseAbi([
  "function weekInfo(uint256) view returns (bytes32 root, uint256 total, uint256 claimed, uint64 postedAt, bool cancelled, bool closed)",
  "function guardian() view returns (address)",
  "function cancelWeek(uint256 weekId)",
]);
export const CANCEL_WINDOW_SECONDS = 24 * 3600;
const WEEKS_BACK = 8;
const DAY_MS = 86_400_000;

export type OnChainWeek = { root: string; total: bigint; postedAt: number; cancelled: boolean };
export type StoredWeek = { root: string | null; total: bigint; status: string } | null;

/** Pure: what's wrong with a posted week, judged against the database. Empty when it matches. */
export function weekProblems(input: { onChain: OnChainWeek; stored: StoredWeek; rebuilt: { root: string; total: bigint } | null }): string[] {
  const problems: string[] = [];
  const { onChain, stored, rebuilt } = input;
  if (!stored) return ["the database has no such week"];
  if (!stored.root) problems.push("the database has no root for this week");
  else if (stored.root.toLowerCase() !== onChain.root.toLowerCase()) problems.push("the posted root differs from the database's");
  if (stored.total !== onChain.total) problems.push("the posted total differs from the database's");
  if (!rebuilt) problems.push("the database has no earners for this week");
  else {
    if (rebuilt.root.toLowerCase() !== onChain.root.toLowerCase()) problems.push("the posted root differs from the one rebuilt from the earners");
    if (rebuilt.total !== onChain.total) problems.push("the posted total differs from the earners' sum");
  }
  return problems;
}

/** Pure: whether a posted week can still be cancelled at `nowSeconds`. */
export function inCancelWindow(week: OnChainWeek, nowSeconds: number): boolean {
  return week.postedAt > 0 && !week.cancelled && nowSeconds < week.postedAt + CANCEL_WINDOW_SECONDS;
}

/** Pure: the week ids of the last `count` weeks, newest first. */
export function recentWeekIds(nowMs: number, count = WEEKS_BACK): bigint[] {
  const latest = weekStart(nowMs).getTime();
  return Array.from({ length: count }, (_, i) => weekIdOf(new Date(latest - i * 7 * DAY_MS)));
}

function guardianKey(chainId: number): Hex | null {
  const raw = (process.env[`POT_WATCHER_GUARDIAN_PRIVATE_KEY_${chainId}`] ?? process.env.POT_WATCHER_GUARDIAN_PRIVATE_KEY)?.trim();
  return raw && /^0x[0-9a-fA-F]{64}$/.test(raw) ? (raw as Hex) : null;
}

async function rebuild(chainId: number, weekId: bigint): Promise<{ root: string; total: bigint } | null> {
  const rows = await database.query<{ wallet: string; amount: string }>(
    "SELECT wallet, amount::text FROM rewards_earnings WHERE chain_id = $1 AND week_id = $2", [chainId, weekId.toString()],
  );
  if (rows.rows.length === 0) return null;
  // The same order the week was built in (rewardsProgramme.calculateWeek): by lower-case wallet.
  const entries = rows.rows.map((row) => ({ wallet: row.wallet.toLowerCase(), amount: BigInt(row.amount) })).sort((a, b) => a.wallet.localeCompare(b.wallet));
  const tree = buildRewardTree(weekId, entries.map((entry) => ({ wallet: getAddress(entry.wallet), amount: entry.amount })));
  return { root: tree.root, total: entries.reduce((sum, entry) => sum + entry.amount, 0n) };
}

/** One pass over every pot. Returns how many weeks failed their check. */
export async function watchRewardsPots(targets: RewardsTarget[], nowMs = Date.now()): Promise<number> {
  let failed = 0;
  for (const target of targets) {
    if (!target.rewardsPot || !isAddress(target.rewardsPot)) continue;
    const chain = getEvmChain(target.chainId);
    if (!chain) continue;
    const pot = getAddress(target.rewardsPot);
    const client = createEvmPublicClient(target.chainId);
    for (const weekId of recentWeekIds(nowMs)) {
      const [root, total, , postedAt, cancelled] = await client.readContract({ address: pot, abi: POT_ABI, functionName: "weekInfo", args: [weekId] });
      const onChain: OnChainWeek = { root, total, postedAt: Number(postedAt), cancelled };
      if (!inCancelWindow(onChain, Math.floor(nowMs / 1000))) continue;
      const row = await database.query<{ root: string | null; total: string; status: string }>(
        "SELECT root, total::text, status FROM rewards_weeks WHERE chain_id = $1 AND week_id = $2", [target.chainId, weekId.toString()],
      );
      const stored: StoredWeek = row.rows[0] ? { root: row.rows[0].root, total: BigInt(row.rows[0].total), status: row.rows[0].status } : null;
      const problems = weekProblems({ onChain, stored, rebuilt: await rebuild(target.chainId, weekId) });
      if (problems.length === 0) {
        console.log(`Rewards pot on ${chain.name}: week ${weekId} matches the database.`);
        continue;
      }
      failed += 1;
      const cancelledTx = await cancelIfKey(target.chainId, pot, weekId, chain);
      const left = Math.max(0, onChain.postedAt + CANCEL_WINDOW_SECONDS - Math.floor(nowMs / 1000));
      console.error(`Rewards pot on ${chain.name}: week ${weekId} doesn't match: ${problems.join("; ")}.`);
      // One alert per hour while the week stays open, so it can't be missed.
      await notifyOnce(
        `rewards-pot-watch:${target.chainId}:${weekId}:${Math.floor(nowMs / 3_600_000)}`,
        adminCard({
          icon: "🚨", title: `Rewards week posted on ${chain.name} doesn't match the database`,
          lines: problems,
          facts: [["Week", new Date(Number(weekId) * 1000).toISOString().slice(0, 10)], ["Network", NETWORK.name],
            ["Time left to cancel", `${Math.floor(left / 3600)} h ${Math.floor((left % 3600) / 60)} min`]],
          action: cancelledTx
            ? `The watcher cancelled it (${cancelledTx}). Check why before posting the week again.`
            : `Cancel it now from the guardian wallet: cancelWeek(${weekId}) on the pot ${pot}.`,
          tagOwner: true,
        }),
        "admin",
      ).catch(() => undefined);
    }
  }
  return failed;
}

async function cancelIfKey(chainId: number, pot: Address, weekId: bigint, chain: NonNullable<ReturnType<typeof getEvmChain>>): Promise<string | null> {
  const key = guardianKey(chainId);
  if (!key) return null;
  try {
    const account = privateKeyToAccount(key);
    const publicClient = createEvmPublicClient(chainId);
    const guardian = await publicClient.readContract({ address: pot, abi: POT_ABI, functionName: "guardian" });
    if (getAddress(guardian) !== account.address) {
      console.error(`The watcher key ${account.address} isn't the pot's guardian (${guardian}); it can only alert.`);
      return null;
    }
    const viemChain = defineChain({ id: chain.chainId, name: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: { default: { http: [...chain.rpcUrls] } } });
    const wallet = createWalletClient({ account, chain: viemChain, transport: fallback(chain.rpcUrls.map((url) => http(url))) });
    const { request } = await publicClient.simulateContract({ account, address: pot, abi: POT_ABI, functionName: "cancelWeek", args: [weekId] });
    const hash = await wallet.writeContract({ ...request, chain: viemChain, account });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 });
    return receipt.status === "success" ? hash : null;
  } catch (error) {
    console.error("The watcher couldn't cancel the week:", error instanceof Error ? error.message.slice(0, 200) : "unknown error");
    return null;
  }
}
