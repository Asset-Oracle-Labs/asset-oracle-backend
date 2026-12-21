import { EVM_CHAINS } from "../config/chainRegistry.js";
import { NETWORK } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { getFeeTokenDecimals } from "./feeToken.js";
import { creditPoints, pointsTargets } from "./pointsEngine.js";
import {
  awardReferralPoints, calculateFinishedWeeks, evaluateAmbassadors, refreshReferralProgress, type RewardsTarget,
} from "./rewardsProgramme.js";
import { postPendingWeeks } from "./rewardsPosting.js";

/**
 * One pass of the rewards programme (rewardsProgramme.ts), run by the points engine under its database lock:
 * referral progress, referral points, trials and monthly levels, weekly earnings, and (mainnet, when switched on)
 * posting to the rewards pot. Each step failing never stops the others.
 */
export function rewardsTargets(): RewardsTarget[] {
  const defaultPot = process.env.REWARDS_POT_ADDRESS?.trim().toLowerCase() || null;
  return pointsTargets(EVM_CHAINS, NETWORK, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, getFeeTokenDecimals()).map((target) => {
    const chain = EVM_CHAINS.find((c) => c.chainId === target.chainId);
    const pot = chain?.contracts.rewardsPot?.toLowerCase() ?? (chain?.default || target.chainId === NETWORK.chainId ? defaultPot : null);
    // Rows indexed before the fee column existed come from Markets V5/V6, which charge 1%.
    return { chainId: target.chainId, manager: target.manager, rewardsPot: pot, defaultFeeBps: 100 };
  });
}

export async function runRewardsProgramme(now = Date.now()): Promise<void> {
  const step = async (name: string, run: () => Promise<unknown>) => {
    try { await run(); } catch (error) { console.warn(`Rewards ${name} skipped:`, error instanceof Error ? error.message : "unknown error"); }
  };
  const targets = rewardsTargets();
  await step("referral progress", () => refreshReferralProgress());
  await step("referral points", () => awardReferralPoints((wallet, type, key, points, metadata) => creditPoints(wallet, type, key, points, metadata), now));
  await step("ambassador levels", () => evaluateAmbassadors(now));
  await step("weekly earnings", () => calculateFinishedWeeks(targets, now));
  await step("weekly posting", () => postPendingWeeks(targets));
}
