import { getAddress, isAddress } from "viem";
import { database } from "../config/database.js";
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
  if ([...HUMAN_VALIDATOR_ADDRESSES, ...activeValidatorAddresses()].some((validator) => validator.toLowerCase() === wallet) || knownValidators.has(wallet)) return "Validator wallets don't take part in referrals.";
  if (isMarketCreatorWallet(wallet)) return "Market creator wallets don't take part in referrals.";
  if (isRegionalCreatorWallet(wallet)) return "Support admin wallets don't take part in referrals.";
  return null;
}

/** True for the owner, validators, market creators and Support admin wallets: they never earn points. */
export function isTeamWallet(address: string): boolean {
  return isAddress(address) && referralExclusion(address) !== null;
}

/**
 * Every wallet that has ever voted as a validator on-chain (current or former, any contract), from the event index
 * and the validators' source links. This catches validators even when VERIFY_VALIDATOR_ADDRESSES isn't set on a
 * service. Refreshed at most every 5 minutes; callers await refreshKnownValidators() before filtering.
 */
const knownValidators = new Set<string>();
let knownValidatorsAt = 0;
let knownValidatorsLoading: Promise<void> | null = null;

export function refreshKnownValidators(now = Date.now()): Promise<void> {
  if (knownValidatorsLoading) return knownValidatorsLoading;
  if (now - knownValidatorsAt < 5 * 60_000) return Promise.resolve();
  knownValidatorsLoading = (async () => {
    try {
      const rows = await database.query<{ wallet: string }>(
        `SELECT DISTINCT lower(wallet_address) AS wallet FROM onchain_stats_events WHERE event_name = 'VoteSubmitted' AND wallet_address IS NOT NULL
         UNION SELECT DISTINCT lower(validator_address) FROM validator_source_links WHERE validator_address IS NOT NULL`,
      ).catch(() => database.query<{ wallet: string }>(
        "SELECT DISTINCT lower(wallet_address) AS wallet FROM onchain_stats_events WHERE event_name = 'VoteSubmitted' AND wallet_address IS NOT NULL",
      ));
      for (const row of rows.rows) if (/^0x[0-9a-f]{40}$/.test(row.wallet)) knownValidators.add(row.wallet);
      knownValidatorsAt = now;
    } catch (error) {
      console.error("Could not load known validators:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      knownValidatorsLoading = null;
    }
  })();
  return knownValidatorsLoading;
}

/** For tests only. */
export function addKnownValidatorForTest(wallet: string): void {
  knownValidators.add(wallet.toLowerCase());
}
