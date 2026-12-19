// Pinned values for the Asset Chain mainnet deployment. Mainnet scripts refuse to
// run if the environment or chain disagree with anything here.
//
// Mainnet wallets, confirmed by the project owner on 18 November 2026 and updated on 2 December 2026:
// - Owner: 0x348F…21c6 (owner, 19 Dec 2026; replaced the MPCVault 0x6b55…dCCf). The treasury and the validator reward
//   pool are still held in the MPCVault.
// - Deployer: a fresh wallet used only for mainnet (security review, 7 Dec 2026: never reuse the testnet one).
// - New on 2 December 2026: the Markets bot and the Quick Rounds operator.
// - Verify validators: the same five as testnet (passed to the deploy as VERIFY_VALIDATOR_WALLETS).

export const MAINNET_CHAIN_ID = 42420n;
/** Mainnet owner wallet (owner, 19 Dec 2026). Also the proposal-fee reviewer and the backend admin wallet. Never sent scheduled gas. */
export const MAINNET_OWNER = "0x348F4b8CDd0a1167389315bB36bC338310C521c6";
export const MAINNET_TREASURY = "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77";
export const MAINNET_VALIDATOR_POOL = "0x327c074c13E399186E5B0535Ef57AbCC90fd4CDD";
/**
 * Dedicated deployment wallet: used once for the mainnet deploys, then emptied. A fresh wallet, never the testnet one
 * (security review, 7 Dec 2026). Pinned by the owner on 7 Dec 2026.
 */
export const MAINNET_DEPLOYER = "0x0C009579E45ae00E488b8e44A994327A56f795aD";
/** The testnet deployer: retired for mainnet, because its key is also used on testnet. */
export const RETIRED_TESTNET_DEPLOYER = "0xa785ceba7db4ec6326d63783a896f15824009b17";
/** Dedicated bot (automation) wallet: publishes, closes, finalises, pays out. Never votes. */
export const MAINNET_AUTOMATION_WALLET = "0x0d48B111C0B5Aa20a54fb1F02Cd7473f3d7E1353";
/** Quick Rounds operator: only records BTC prices for Quick Rounds. Its own wallet, so it never clashes with the bot. */
export const MAINNET_QUICK_ROUNDS_OPERATOR = "0x9713d332890aAD0703c80270Efe3BECc7aa332c4";
/**
 * Market creators on mainnet: none (owner's decision, 1 Dec 2026). 0x96adb1…691a is now the Regional creator's wallet
 * and 0x8b8a…9459 is not used on mainnet.
 */
export const MAINNET_MARKET_CREATORS: readonly string[] = [];
/**
 * Validator wallets pinned here. 0xb941…b8a is not a validator: it is only the gas top-up wallet
 * (GAS_TOPUP_WALLET in src/services/weeklyGasRules.ts; owner, 19 Dec 2026).
 */
export const MAINNET_VALIDATORS = [
  "0x3d3724d20d9d5db5a40819869057b37465a0c67d",
  "0xb23c61d8506d1cfbc27d56834e6d684b8ee24f01",
] as const;

/** USDT on Asset Chain mainnet (docs.assetchain.org contract addresses). Decimals are read on-chain. */
export const MAINNET_USDT = "0x26E490d30e73c36800788DC6d6315946C4BbEa24";
/** Markets Stablecoin enum: USDC = 0, USDT = 1, CNGN = 2. */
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

/** Refuse to run until the mainnet owner address has been pinned above. */
export function assertOwnerPinned(): void {
  if (/^0x0{40}$/i.test(MAINNET_OWNER)) {
    throw new Error("MAINNET_OWNER is not set yet: pin the mainnet owner wallet in contracts/scripts/mainnet-config.ts first.");
  }
  assertDeployerPinned();
  if (MAINNET_VALIDATORS.some((validator) => validator.toLowerCase() === MAINNET_OWNER.toLowerCase())) {
    throw new Error("The mainnet owner must not also be a validator.");
  }
  const roles = [MAINNET_OWNER, MAINNET_DEPLOYER, MAINNET_AUTOMATION_WALLET, MAINNET_QUICK_ROUNDS_OPERATOR, MAINNET_TREASURY, MAINNET_VALIDATOR_POOL, ...MAINNET_VALIDATORS];
  if (new Set(roles.map((address) => address.toLowerCase())).size !== roles.length) {
    throw new Error("Owner, deployer, bot, Quick Rounds operator, treasury, reward pool and validators must all be different wallets.");
  }
  if (MAINNET_MARKET_CREATORS.some((creator) => [MAINNET_DEPLOYER, ...MAINNET_VALIDATORS].some((other) => other.toLowerCase() === creator.toLowerCase()))) {
    throw new Error("A market maker must not also be the deployer or a validator.");
  }
}

/** Refuse to run until the fresh mainnet deployer is pinned, and never with the testnet deployer. */
export function assertDeployerPinned(): void {
  if (/^0x0{40}$/i.test(MAINNET_DEPLOYER)) {
    throw new Error("MAINNET_DEPLOYER is not set yet: pin the fresh mainnet deployer wallet in contracts/scripts/mainnet-config.ts first.");
  }
  if (MAINNET_DEPLOYER.toLowerCase() === RETIRED_TESTNET_DEPLOYER.toLowerCase()) {
    throw new Error("The testnet deployer must not deploy mainnet. Use the fresh mainnet deployer.");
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
      `Refusing to send mainnet transactions. Set MAINNET_DEPLOY_CONFIRM=${MAINNET_DEPLOY_CONFIRMATION} for this run only.`,
    );
  }
}
