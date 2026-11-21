/**
 * Asset Oracle Verify's own validators: exactly five wallets, and three matching votes decide (3 of 5), the same as
 * the AssetOracleVerify contract. They are separate from the Markets validators and are set only by
 * VERIFY_VALIDATOR_ADDRESSES (comma-separated public addresses). Until five different valid addresses are set,
 * Verify has no validators, so nobody can vote and nothing is decided.
 */
export const VERIFY_SEATS = 5;
export const VERIFY_VOTES_TO_DECIDE = 3;

export function verifyValidators(env: NodeJS.ProcessEnv = process.env): string[] {
  const list = [...new Set((env.VERIFY_VALIDATOR_ADDRESSES ?? "").split(",").map((value) => value.trim().toLowerCase())
    .filter((value) => /^0x[0-9a-f]{40}$/.test(value)))];
  return list.length === VERIFY_SEATS ? list : [];
}

export function verifyValidatorsReady(env: NodeJS.ProcessEnv = process.env): boolean {
  return verifyValidators(env).length === VERIFY_SEATS;
}

export function isVerifyValidator(address: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return verifyValidators(env).includes(address.trim().toLowerCase());
}

/** Votes needed to decide: always 3 of the 5 validators. */
export function verifyVotesToDecide(_validatorCount: number = VERIFY_SEATS): number {
  return VERIFY_VOTES_TO_DECIDE;
}
