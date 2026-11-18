// Pinned values for the Asset Chain mainnet deployment. Mainnet scripts refuse to
// run if the environment or chain disagree with anything here.
//
// Treasury, validator reward pool and validators are the same wallets as the Enugu testnet
// deployment. The owner is a NEW MPCVault multisig wallet (2 of 3 approvals), separate from the
// validators: paste its address below before deploying. Until then every mainnet script refuses.

export const MAINNET_CHAIN_ID = 42420n;
/** MPCVault owner wallet (2-of-3). Not set yet: replace the zero address with it. */
export const MAINNET_OWNER = "0x0000000000000000000000000000000000000000";
export const MAINNET_TREASURY = "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77";
export const MAINNET_VALIDATOR_POOL = "0xb86e97b85e816ed0fe170a2dc3b5558232792553";
export const MAINNET_VALIDATORS = [
  "0x3d3724d20d9d5db5a40819869057b37465a0c67d",
  "0xb94185491c78e7331c5d53e9b0df74970b3c9b8a",
  "0xb23c61d8506d1cfbc27d56834e6d684b8ee24f01",
] as const;

/** USDT on Asset Chain mainnet (docs.assetchain.org contract addresses). Decimals are read on-chain. */
export const MAINNET_USDT = "0x26E490d30e73c36800788DC6d6315946C4BbEa24";
/** AssetOracleMarketManager.Stablecoin enum: USDC = 0, USDT = 1, CNGN = 2. */
export const STABLECOIN_USDC = 0;
export const STABLECOIN_USDT = 1;
export const STABLECOIN_CNGN = 2;

/** Proposal fee in whole tokens; atomic fee = 10 * 10**decimals. */
export const PROPOSAL_FEE_WHOLE_TOKENS = 10n;

/** Value MAINNET_DEPLOY_CONFIRM must hold before any mainnet transaction is sent. */
export const MAINNET_DEPLOY_CONFIRMATION = "deploy-to-asset-chain-mainnet-42420";

/**
 * Each side needs at least 5 USDT by closing time, or the market is refunded in full (mainnet
 * audit). Without it, one tiny stake on an empty side would turn a full refund into a settled
 * market. The owner can change it later for new markets with setMinimumPerSide.
 */
export const MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS = 5n;

/** Refuse to run until the MPCVault owner address has been pinned above. */
export function assertOwnerPinned(): void {
  if (/^0x0{40}$/i.test(MAINNET_OWNER)) {
    throw new Error("MAINNET_OWNER is not set yet: pin the MPCVault owner wallet in contracts/scripts/mainnet-config.ts first.");
  }
  if (MAINNET_VALIDATORS.some((validator) => validator.toLowerCase() === MAINNET_OWNER.toLowerCase())) {
    throw new Error("The mainnet owner must not also be a validator.");
  }
}

export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function assertMainnetDeployConfirmed(): void {
  if (process.env.MAINNET_DEPLOY_CONFIRM?.trim() !== MAINNET_DEPLOY_CONFIRMATION) {
    throw new Error(
      `Refusing to send mainnet transactions. Run preflight-mainnet first, then set MAINNET_DEPLOY_CONFIRM=${MAINNET_DEPLOY_CONFIRMATION} for this run only.`,
    );
  }
}
