import { getAddress, isAddress } from "viem";
import { HUMAN_VALIDATOR_ADDRESSES } from "../config/assetOracle.js";
import { activeValidatorAddresses, isAdminWallet, isMarketCreatorWallet, isRegionalCreatorWallet } from "./adminAuth.js";

/**
 * Team wallets do not take part in referrals or points: the owner runs the platform, market creators approve
 * markets, validators decide results (they are paid from the validators' pool instead), and Support admin wallets
 * help the owner. They cannot create a referral link, earn any points, or be counted as someone's referral.
 * Returns why a wallet is excluded, or null when it may take part.
 */
export function referralExclusion(address: string): string | null {
  if (!isAddress(address)) return "A valid wallet address is required.";
  const wallet = getAddress(address).toLowerCase();
  if (isAdminWallet(wallet)) return "The owner wallet doesn't take part in referrals.";
  if ([...HUMAN_VALIDATOR_ADDRESSES, ...activeValidatorAddresses()].some((validator) => validator.toLowerCase() === wallet)) return "Validator wallets don't take part in referrals.";
  if (isMarketCreatorWallet(wallet)) return "Market creator wallets don't take part in referrals.";
  if (isRegionalCreatorWallet(wallet)) return "Support admin wallets don't take part in referrals.";
  return null;
}

/** True for the owner, validators, market creators and Support admin wallets: they never earn points. */
export function isTeamWallet(address: string): boolean {
  return isAddress(address) && referralExclusion(address) !== null;
}
