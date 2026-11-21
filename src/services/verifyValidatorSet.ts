import { HUMAN_VALIDATOR_ADDRESSES } from "../config/assetOracle.js";

/**
 * Asset Oracle Verify's own validators, separate from the Markets validators (which live on the market contracts).
 * VERIFY_VALIDATOR_ADDRESSES (comma-separated public addresses) sets them; until it is set, Verify uses the Markets
 * validator list. A majority decides: 2 of 3, 3 of 5.
 */
export function verifyValidators(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (env.VERIFY_VALIDATOR_ADDRESSES ?? "").split(",").map((value) => value.trim().toLowerCase())
    .filter((value) => /^0x[0-9a-f]{40}$/.test(value));
  const list = configured.length > 0 ? configured : HUMAN_VALIDATOR_ADDRESSES.map((value) => value.toLowerCase());
  return [...new Set(list)];
}

export function isVerifyValidator(address: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return verifyValidators(env).includes(address.trim().toLowerCase());
}

/** Votes needed to decide: a strict majority of the validators (2 of 3, 3 of 5), never fewer than 2. */
export function verifyVotesToDecide(validatorCount: number): number {
  return Math.max(2, Math.floor(validatorCount / 2) + 1);
}
