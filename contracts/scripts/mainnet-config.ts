// Pinned values for the Asset Chain mainnet deployment. Mainnet scripts refuse to
// run if the environment or chain disagree with anything here.
//
// Owner, Treasury, validator reward pool and validators are the same wallets as the
// Enugu testnet deployment (see deploy.ts / preflight-enugu.ts).

export const MAINNET_CHAIN_ID = 42420n;
export const MAINNET_OWNER = "0x3d3724d20d9d5db5a40819869057b37465a0c67d";
export const MAINNET_TREASURY = "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77";
export const MAINNET_VALIDATOR_POOL = "0xb86e97b85e816ed0fe170a2dc3b5558232792553";
export const MAINNET_VALIDATORS = [
  MAINNET_OWNER,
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
