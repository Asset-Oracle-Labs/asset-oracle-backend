import { getAddress, isAddress } from "viem";
import { HUMAN_VALIDATOR_ADDRESSES } from "../config/assetOracle.js";
import { activeValidatorAddresses, isAdminWallet, isMarketCreatorWallet } from "./adminAuth.js";

/**
 * Team wallets do not take part in referrals: the owner runs the platform, market creators approve
 * markets, and validators decide results. They cannot create a referral link, earn referral points,
 * or be counted as someone's referral. Returns why a wallet is excluded, or null when it may take part.
 */
export function referralExclusion(address: string): string | null {
  if (!isAddress(address)) return "A valid wallet address is required.";
  const wallet = getAddress(address).toLowerCase();
  if (isAdminWallet(wallet)) return "The owner wallet doesn't take part in referrals.";
  if ([...HUMAN_VALIDATOR_ADDRESSES, ...activeValidatorAddresses()].some((validator) => validator.toLowerCase() === wallet)) return "Validator wallets don't take part in referrals.";
  if (isMarketCreatorWallet(wallet)) return "Market creator wallets don't take part in referrals.";
  return null;
}
