import { createPublicClient, formatUnits, getAddress, http, isAddress, parseAbi, type Address } from "viem";
import { fetchGenesisHolder } from "./assetClaw.js";

/**
 * Holder booster (Points v2): wallets holding at least 100,000 SHALOM, or an AssetClaw Genesis 625 NFT, earn ×2 on the
 * points they are credited. Holding both is still ×2. Checked when points are credited, so it follows what the wallet
 * holds at that moment. SHALOM is read on Asset Chain mainnet; Genesis 625 comes from AssetClaw's signed holder check,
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

export type BoosterCheck = {
  boosted: boolean;
  shalom: { holds: boolean; balance: string } | null;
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
        return { holds: Number(amount) >= settings.shalomMin, balance: amount };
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
