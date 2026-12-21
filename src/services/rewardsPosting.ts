import { createWalletClient, defineChain, fallback, getAddress, http, isAddress, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { createEvmPublicClient, getEvmChain } from "../config/chainRegistry.js";
import { calculateWeek, ensureRewardsTables, type RewardsTarget } from "./rewardsProgramme.js";

/**
 * Posts calculated weeks to the rewards pot (contracts/contracts/AssetOracleRewardsPot.sol). Off unless
 * REWARDS_POSTING_ENABLED=true and, per chain, the pot address (EVM_CHAINS_JSON contracts.rewardsPot, or
 * REWARDS_POT_ADDRESS for the default chain) and the poster key (REWARDS_POSTER_PRIVATE_KEY_<chainId>, or
 * REWARDS_POSTER_PRIVATE_KEY) are set. The poster wallet can only post weeks and return unallocated money to the
 * treasury; it can never send money anywhere else.
 *
 * For each finished week: move the pot's credit out of Markets (withdrawFor), recalculate, post the root and total,
 * then return the part of that week's pot share that nobody earned to the treasury. A week becomes claimable 24 hours
 * after posting, unless the owner or guardian cancels it on the contract.
 */

const POT_ABI = parseAbi([
  "function token() view returns (address)",
  "function unallocated() view returns (uint256)",
  "function weekInfo(uint256) view returns (bytes32 root, uint256 total, uint256 claimed, uint64 postedAt, bool cancelled, bool closed)",
  "function postWeek(uint256 weekId, bytes32 root, uint256 total)",
  "function returnToTreasury(uint256 amount)",
]);
const MARKETS_ABI = parseAbi([
  "function withdrawable(address account, address token) view returns (uint256)",
  "function withdrawFor(address account, address token)",
]);

export function postingEnabled(): boolean {
  return process.env.REWARDS_POSTING_ENABLED?.trim() === "true";
}

function posterKey(chainId: number): Hex | null {
  const raw = (process.env[`REWARDS_POSTER_PRIVATE_KEY_${chainId}`] ?? process.env.REWARDS_POSTER_PRIVATE_KEY)?.trim();
  return raw && /^0x[0-9a-fA-F]{64}$/.test(raw) ? (raw as Hex) : null;
}

/** Posts (and returns leftovers for) every finished week that is ready. Never throws; returns how many it handled. */
export async function postPendingWeeks(targets: RewardsTarget[]): Promise<number> {
  if (!postingEnabled()) return 0;
  await ensureRewardsTables();
  let handled = 0;
  for (const target of targets) {
    const key = posterKey(target.chainId);
    const chain = getEvmChain(target.chainId);
    if (!key || !chain || !target.rewardsPot || !isAddress(target.rewardsPot)) continue;
    try {
      handled += await postForChain(target, key, chain);
    } catch (error) {
      console.warn(`Rewards posting on chain ${target.chainId} stopped:`, error instanceof Error ? error.message : "unknown error");
    }
  }
  return handled;
}

async function postForChain(target: RewardsTarget, key: Hex, chain: NonNullable<ReturnType<typeof getEvmChain>>): Promise<number> {
  const pot = getAddress(target.rewardsPot!);
  const manager = getAddress(target.manager);
  const publicClient = createEvmPublicClient(target.chainId);
  const viemChain = defineChain({ id: chain.chainId, name: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: { default: { http: [...chain.rpcUrls] } } });
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain: viemChain, transport: fallback(chain.rpcUrls.map((url) => http(url))) });
  const send = async (address: `0x${string}`, abi: typeof POT_ABI | typeof MARKETS_ABI, functionName: string, args: unknown[]) => {
    const { request } = await publicClient.simulateContract({ account, address, abi, functionName, args } as never);
    const hash = await wallet.writeContract({ ...(request as object), chain: viemChain, account } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`${functionName} failed (${hash}).`);
    return hash;
  };
  const token = await publicClient.readContract({ address: pot, abi: POT_ABI, functionName: "token" });
  const weeks = await database.query<{ week_id: string; week_start: Date; status: string }>(
    `SELECT week_id::text, week_start, status FROM rewards_weeks
      WHERE chain_id = $1 AND manager_address = $2 AND (status = 'CALCULATED' OR (status = 'EMPTY' AND returned_tx IS NULL AND pot_inflow > 0))
      ORDER BY week_id LIMIT 4`,
    [target.chainId, target.manager],
  );
  let handled = 0;
  for (const week of weeks.rows) {
    const credited = await publicClient.readContract({ address: manager, abi: MARKETS_ABI, functionName: "withdrawable", args: [pot, token] });
    if (credited > 0n) await send(manager, MARKETS_ABI, "withdrawFor", [pot, token]);
    const result = await calculateWeek(target, new Date(week.week_start));
    const row = (await database.query<{ root: string | null; total: string; pot_inflow: string; status: string }>(
      "SELECT root, total::text, pot_inflow::text, status FROM rewards_weeks WHERE chain_id = $1 AND week_id = $2", [target.chainId, week.week_id],
    )).rows[0];
    const weekId = BigInt(week.week_id);
    if (result.status === "CALCULATED" && row.root) {
      const info = await publicClient.readContract({ address: pot, abi: POT_ABI, functionName: "weekInfo", args: [weekId] });
      let postedTx: string | null = null;
      if (info[3] === 0n) {
        postedTx = await send(pot, POT_ABI, "postWeek", [weekId, row.root as Hex, BigInt(row.total)]);
      } else if ((info[0] as string).toLowerCase() !== row.root.toLowerCase()) {
        throw new Error(`Week ${week.week_id} is already on the pot with a different root; stopping for the owner to look.`);
      }
      await database.query(
        "UPDATE rewards_weeks SET status = 'POSTED', posted_tx = COALESCE($3, posted_tx), posted_at = NOW() WHERE chain_id = $1 AND week_id = $2",
        [target.chainId, week.week_id, postedTx],
      );
    }
    const leftover = BigInt(row.pot_inflow) - BigInt(row.total);
    if (leftover > 0n) {
      const unallocated = await publicClient.readContract({ address: pot, abi: POT_ABI, functionName: "unallocated" });
      const amount = leftover < unallocated ? leftover : unallocated;
      if (amount > 0n) {
        const hash = await send(pot, POT_ABI, "returnToTreasury", [amount]);
        await database.query("UPDATE rewards_weeks SET returned_tx = $3 WHERE chain_id = $1 AND week_id = $2", [target.chainId, week.week_id, hash]);
      }
    } else if (result.status === "EMPTY") {
      await database.query("UPDATE rewards_weeks SET returned_tx = 'none' WHERE chain_id = $1 AND week_id = $2", [target.chainId, week.week_id]);
    }
    handled += 1;
  }
  return handled;
}
