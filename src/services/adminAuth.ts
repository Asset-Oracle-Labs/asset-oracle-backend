import { getAddress, isAddress } from "viem";
import { HUMAN_VALIDATOR_ADDRESSES } from "../config/assetOracle.js";
import { verifyValidators } from "./verifyValidatorSet.js";

export type ValidatorNumber = 1 | 2 | 3 | 4 | 5;
export type WalletRole =
  | "OWNER"
  | "VALIDATOR_1"
  | "VALIDATOR_2"
  | "VALIDATOR_3"
  | "VALIDATOR_4"
  | "VALIDATOR_5"
  | "MARKET_CREATOR"
  | "REGIONAL_CREATOR"
  | "USER";

function configuredWallets(...values: Array<string | undefined>): string[] {
  return values
    .filter((value): value is string => Boolean(value))
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => isAddress(value))
    .map((value) => getAddress(value));
}

/**
 * The owner is deliberately read from the single ADMIN_WALLET_ADDRESS setting.
 * Do not add employee/creator wallets to this setting.
 */
export function isAdminWallet(address: string): boolean {
  if (!isAddress(address)) return false;

  const owner = process.env.ADMIN_WALLET_ADDRESS?.trim();
  if (!owner || !isAddress(owner)) return false;

  return getAddress(owner) === getAddress(address);
}

export function isMarketCreatorWallet(address: string): boolean {
  if (!isAddress(address)) return false;

  const creators = configuredWallets(
    process.env.MARKET_CREATOR_WALLET_ADDRESSES,
  );

  const normalizedAddress = getAddress(address);
  return creators.includes(normalizedAddress) || isAdminWallet(normalizedAddress);
}

/**
 * Support admin wallets (REGIONAL_CREATOR_WALLET_ADDRESSES; the role keeps its old name REGIONAL_CREATOR).
 * They open the site's Support admin page and nothing else: they cannot propose markets for free, submit release
 * dates, or review, approve or reject anything. Any duty added later must be checked here, on the server.
 */
export function isRegionalCreatorWallet(address: string): boolean {
  if (!isAddress(address)) return false;
  return configuredWallets(process.env.REGIONAL_CREATOR_WALLET_ADDRESSES).includes(getAddress(address));
}

/**
 * The validators the app recognises. Once VERIFY_VALIDATOR_ADDRESSES holds the five Verify validators (Version 5,
 * where one set of five votes on both Markets and Verify), those five; until then, the three built into the older
 * contracts.
 */
export function activeValidatorAddresses(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const five = verifyValidators(env);
  return five.length > 0 ? five : HUMAN_VALIDATOR_ADDRESSES;
}

export function getHumanValidatorNumber(address: string, env: NodeJS.ProcessEnv = process.env): ValidatorNumber | null {
  if (!isAddress(address)) return null;
  const normalized = getAddress(address);
  const index = activeValidatorAddresses(env).findIndex(
    (validator) => getAddress(validator) === normalized,
  );
  return index < 0 ? null : (index + 1) as ValidatorNumber;
}

export function isHumanValidator(address: string): boolean {
  return getHumanValidatorNumber(address) !== null;
}

export function getWalletRole(address: string): WalletRole {
  if (!isAddress(address)) return "USER";
  if (isAdminWallet(address)) return "OWNER";
  const validatorNumber = getHumanValidatorNumber(address);
  if (validatorNumber !== null) return `VALIDATOR_${validatorNumber}`;
  if (isMarketCreatorWallet(address)) return "MARKET_CREATOR";
  if (isRegionalCreatorWallet(address)) return "REGIONAL_CREATOR";
  return "USER";
}

export function getWalletRoleDetails(address: string) {
  const isOwner = isAdminWallet(address);
  const validatorNumber = getHumanValidatorNumber(address);
  return {
    role: getWalletRole(address),
    isOwner,
    humanValidator: validatorNumber !== null,
    validatorNumber,
    permissions: {
      createMarketProposal: isMarketCreatorWallet(address),
      // Free Regional proposals were removed with the Regional creator role.
      createRegionalProposal: false,
      submitPaidMarketProposal: !isMarketCreatorWallet(address),
      viewOwnProposals: true,
      reviewAllProposals: isOwner || isMarketCreatorWallet(address),
      approveOrRejectProposals: isOwner || isMarketCreatorWallet(address),
      isHumanValidator: validatorNumber !== null,
      validatorNumber,
    },
  };
}
