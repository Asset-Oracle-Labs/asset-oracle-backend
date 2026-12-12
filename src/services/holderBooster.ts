import { createPublicClient, formatUnits, getAddress, http, isAddress, parseAbi, type Address } from "viem";
import { fetchGenesisHolder } from "./assetClaw.js";

/**
 * Holder booster (Points v2): wallets holding at least 100,000 SHALOM, or an AssetClaw Genesis 625 NFT, earn ×2 on the
 * points they are credited. Holding both is still ×2. Checked when points are credited. SHALOM must also have been
 * held through the week before (deep audit D15): the balance is read now and 2, 4 and 7 days earlier, and the lowest
 * of these must reach the minimum, so the same tokens can't be passed from wallet to wallet to boost each in turn. SHALOM is read on Asset Chain mainnet; Genesis 625 comes from AssetClaw's signed holder check,
 * kept as proof.
 */

export type BoosterSettings = { on: boolean; shalomToken: Address; shalomMin: number; holdingsRpc: string };

/** Pure: booster settings. POINTS_BOOSTER_ENABLED=false turns it off. */
export function boosterSettings(env: NodeJS.ProcessEnv = process.env): BoosterSettings {
  const token = env.POINTS_BOOSTER_SHALOM_TOKEN?.trim();
  const min = Number(env.POINTS_BOOSTER_SHALOM_MIN?.trim() || 100_000);
  return {
    on: env.POINTS_BOOSTER_ENABLED?.trim().toLowerCase() !== "false",
    shalomToken: getAddress(token && isAddress(token) ? token : "0xf20f989caf263c513f9183b4fed88f14fc04c8db"),
    shalomMin: Number.isFinite(min) && min > 0 ? min : 100_000,
    holdingsRpc: env.POINTS_BOOSTER_RPC_URL?.trim() || "https://mainnet-rpc.assetchain.org",
  };
}

export type ShalomCheck = {
  holds: boolean;
  balance: string;
  /** Lowest balance at the week's sample points, when they could be read. */
  lowestThisWeek?: string;
  /** "passed"/"failed" for the week check; "unavailable" when the RPC couldn't read old balances (current balance used). */
  weekCheck?: "passed" | "failed" | "unavailable";
};

export type BoosterCheck = {
  boosted: boolean;
  shalom: ShalomCheck | null;
  genesis: { holds: boolean; claws: number; block: number | null; signature: unknown; body: string } | null;
};

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);

/**
 * Pure: the booster applies when either check says the wallet holds. A failed check counts as unknown: if the other
 * check holds, the booster applies; if neither holds and one failed, the caller tries again later.
 */
export function boosterDecision(shalom: { holds: boolean } | null, genesis: { holds: boolean } | null): boolean | null {
  if (shalom?.holds || genesis?.holds) return true;
  if (shalom === null || genesis === null) return null;
  return false;
}

/** Days before now at which the SHALOM balance is also read (deep audit D15). */
export const WEEK_SAMPLE_DAYS = [2, 4, 7] as const;

/**
 * Pure: block numbers about `days` before the newest block, from the average block time between two blocks.
 * Never below block 1.
 */
export function weekSampleBlocks(
  latest: { number: bigint; timestamp: bigint },
  earlier: { number: bigint; timestamp: bigint },
  days: readonly number[] = WEEK_SAMPLE_DAYS,
): bigint[] {
  const blocks = latest.number - earlier.number;
  const seconds = latest.timestamp - earlier.timestamp;
  if (blocks <= 0n || seconds <= 0n) throw new Error("Can't work out the block time.");
  return days.map((day) => {
    const back = (BigInt(Math.round(day * 86_400)) * blocks) / seconds;
    const block = latest.number - back;
    return block < 1n ? 1n : block;
  });
}

/** Pure: the week check passes when every balance read (now and earlier) reaches the minimum. */
export function heldAllWeek(balances: readonly number[], min: number): boolean {
  return balances.length > 0 && balances.every((balance) => balance >= min);
}

/** Checks one wallet. Returns null when it cannot be decided now (a check failed and the other did not hold). */
export async function checkBooster(wallet: string, settings = boosterSettings()): Promise<BoosterCheck | null> {
  if (!settings.on) return { boosted: false, shalom: null, genesis: null };
  const address = getAddress(wallet);
  const client = createPublicClient({ transport: http(settings.holdingsRpc, { timeout: 10_000, retryCount: 1 }) });
  const [shalom, genesis] = await Promise.all([
    (async () => {
      try {
        const [balance, decimals] = await Promise.all([
          client.readContract({ address: settings.shalomToken, abi: erc20, functionName: "balanceOf", args: [address] }),
          client.readContract({ address: settings.shalomToken, abi: erc20, functionName: "decimals" }),
        ]);
        const amount = formatUnits(balance, Number(decimals));
        if (Number(amount) < settings.shalomMin) return { holds: false, balance: amount } satisfies ShalomCheck;
        // Deep audit D15: it must also have held the minimum 2, 4 and 7 days ago. If the RPC can't read old balances,
        // the current balance is used as before, and the proof says so.
        let earlier: number[];
        try {
          const latest = await client.getBlock();
          const sample = await client.getBlock({ blockNumber: latest.number - 1_000n > 0n ? latest.number - 1_000n : 1n });
          const blocks = weekSampleBlocks(latest, sample);
          const old = await Promise.all(blocks.map((blockNumber) =>
            client.readContract({ address: settings.shalomToken, abi: erc20, functionName: "balanceOf", args: [address], blockNumber })));
          earlier = old.map((value) => Number(formatUnits(value, Number(decimals))));
        } catch (error) {
          console.warn("Holder booster: old SHALOM balances couldn't be read, so only the current balance was checked:",
            error instanceof Error ? error.message.slice(0, 120) : "unknown error");
          return { holds: true, balance: amount, weekCheck: "unavailable" } satisfies ShalomCheck;
        }
        const lowest = Math.min(Number(amount), ...earlier);
        const held = heldAllWeek([Number(amount), ...earlier], settings.shalomMin);
        return { holds: held, balance: amount, lowestThisWeek: String(lowest), weekCheck: held ? "passed" : "failed" } satisfies ShalomCheck;
      } catch { return null; }
    })(),
    (async () => {
      // Without an AssetClaw key the Genesis check can never run: count it as not holding instead of retrying forever.
      if (!process.env.ASSETCLAW_API_KEY?.trim()) return { holds: false, claws: 0, block: null, signature: null, body: "no ASSETCLAW_API_KEY" };
      try {
        const answer = await fetchGenesisHolder(address);
        return { holds: answer.holder, claws: answer.claws, block: answer.block, signature: answer.signature, body: answer.body };
      } catch { return null; }
    })(),
  ]);
  const boosted = boosterDecision(shalom, genesis);
  return boosted === null ? null : { boosted, shalom, genesis };
}
