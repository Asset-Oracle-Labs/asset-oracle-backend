/**
 * Network selection for a single backend deployment.
 *
 * Each deployment (testnet or mainnet) runs the same code with its own database and
 * environment. NETWORK picks the profile; it defaults to "testnet" so existing
 * deployments keep their current behaviour without any environment change.
 */

export type NetworkName = "testnet" | "mainnet";
export type SubmissionNetwork = "TESTNET" | "MAINNET";
export type FeeTokenSymbol = "USDC" | "USDT";

export type NetworkProfile = {
  name: NetworkName;
  /** Value stored in paid-submission tables (`network` column). */
  submissionNetwork: SubmissionNetwork;
  /** Prefix for network-specific secrets, e.g. ASSET_ORACLE_TESTNET_PAID_SUBMISSION_TREASURY_ADDRESS. */
  envPrefix: "TESTNET" | "MAINNET";
  chainId: number;
  chainName: string;
  /** Short, human-readable label used in error messages. */
  label: string;
  defaultRpcUrl: string;
  explorerUrl: string;
  /** Key for single-row worker state tables. Testnet keeps its historical "enugu" key. */
  workerKey: string;
  feeToken: {
    symbol: FeeTokenSymbol;
    address: `0x${string}`;
    /** Known decimals, or null when they must be read on-chain before use. */
    decimals: number | null;
    /** AssetOracleMarketManager.Stablecoin enum value: USDC = 0, USDT = 1. */
    stablecoinIndex: 0 | 1;
  };
  /** Proposal fee in whole tokens; atomic amount = fee * 10^decimals. */
  proposalFeeWholeTokens: bigint;
  /** Default first block for the on-chain stats indexer; null means it must be configured explicitly. */
  defaultStatsIndexerStartBlock: bigint | null;
  corsOrigins: readonly string[];
};

export const NETWORK_PROFILES: Readonly<Record<NetworkName, NetworkProfile>> = {
  testnet: {
    name: "testnet",
    submissionNetwork: "TESTNET",
    envPrefix: "TESTNET",
    chainId: 42421,
    chainName: "Asset Chain Enugu Testnet",
    label: "Asset Chain Enugu testnet",
    defaultRpcUrl: "https://enugu-rpc.assetchain.org",
    explorerUrl: "https://scan-testnet.assetchain.org",
    workerKey: "enugu",
    feeToken: {
      symbol: "USDC",
      address: "0xc33741fddEBeA854d265db6F9707900Efb0211a2",
      decimals: 6,
      stablecoinIndex: 0,
    },
    proposalFeeWholeTokens: 10n,
    defaultStatsIndexerStartBlock: 4_502_688n,
    // Only the sites that serve the testnet app. assetoracleapp.xyz belongs to mainnet now that
    // testnet runs on its own subdomain; the old Vercel and asset-oracle.onrender.com addresses
    // no longer serve this app and were removed (November 2026 audit).
    corsOrigins: [
      "https://testnet.assetoracleapp.xyz",
      // The Render address of the testnet site; still live and used for the social preview image.
      "https://asset-oracle-bzmn.onrender.com",
    ],
  },
  mainnet: {
    name: "mainnet",
    submissionNetwork: "MAINNET",
    envPrefix: "MAINNET",
    chainId: 42420,
    chainName: "Asset Chain Mainnet",
    label: "Asset Chain mainnet",
    defaultRpcUrl: "https://mainnet-rpc.assetchain.org",
    explorerUrl: "https://scan.assetchain.org",
    workerKey: "mainnet",
    feeToken: {
      symbol: "USDT",
      address: "0x26E490d30e73c36800788DC6d6315946C4BbEa24",
      // Read on-chain at startup; never assumed.
      decimals: null,
      stablecoinIndex: 1,
    },
    proposalFeeWholeTokens: 10n,
    // Set ASSET_ORACLE_INDEXER_START_BLOCK to the mainnet manager deployment block.
    defaultStatsIndexerStartBlock: null,
    corsOrigins: [
      "https://assetoracleapp.xyz",
      "https://www.assetoracleapp.xyz",
    ],
  },
};

/** Resolves NETWORK; unset means testnet, anything unknown fails closed. */
export function resolveNetworkName(env: NodeJS.ProcessEnv = process.env): NetworkName {
  const raw = env.NETWORK?.trim().toLowerCase();
  if (!raw) return "testnet";
  if (raw === "testnet" || raw === "mainnet") return raw;
  throw new Error(`Unsupported NETWORK "${env.NETWORK}". Use "testnet" or "mainnet".`);
}

export function getNetworkProfile(env: NodeJS.ProcessEnv = process.env): NetworkProfile {
  return NETWORK_PROFILES[resolveNetworkName(env)];
}

/** The profile for this process. */
export const NETWORK: NetworkProfile = getNetworkProfile();

/** RPC URL for this deployment: ASSET_CHAIN_RPC_URL overrides the profile default. */
export function getRpcUrl(env: NodeJS.ProcessEnv = process.env, profile: NetworkProfile = NETWORK): string {
  return env.ASSET_CHAIN_RPC_URL?.trim() || profile.defaultRpcUrl;
}

/** Atomic proposal fee for a token with the given decimals (10 tokens). */
export function proposalFeeAtomic(decimals: number, profile: NetworkProfile = NETWORK): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error("Fee token decimals must be an integer between 0 and 36.");
  }
  return profile.proposalFeeWholeTokens * 10n ** BigInt(decimals);
}

/** Reads a network-prefixed env var, e.g. envFor("PAYMENT_CONFIRMATIONS") -> ASSET_ORACLE_TESTNET_PAYMENT_CONFIRMATIONS. */
export function envFor(suffix: string, env: NodeJS.ProcessEnv = process.env, profile: NetworkProfile = NETWORK): string | undefined {
  return env[`ASSET_ORACLE_${profile.envPrefix}_${suffix}`]?.trim() || undefined;
}

/** Payment confirmations required before a paid proposal counts as paid. */
export function getPaymentConfirmations(env: NodeJS.ProcessEnv = process.env, profile: NetworkProfile = NETWORK): number {
  return Number(envFor("PAYMENT_CONFIRMATIONS", env, profile) || "2");
}

/** Extra frontend origins from FRONTEND_URL plus the profile's fixed allow-list. */
export function getAllowedOrigins(env: NodeJS.ProcessEnv = process.env, profile: NetworkProfile = NETWORK): Set<string> {
  const configured = (env.FRONTEND_URL || "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return new Set([...configured, ...profile.corsOrigins]);
}

/**
 * Startup guard. Testnet keeps its existing, more permissive start-up behaviour.
 * Mainnet refuses to start without its own contract address and with a mismatched ASSET_CHAIN_ID.
 */
export function assertNetworkReady(env: NodeJS.ProcessEnv = process.env, profile: NetworkProfile = getNetworkProfile(env)): void {
  if (profile.name !== "mainnet") return;
  if (env.ASSET_CHAIN_ID?.trim() && Number(env.ASSET_CHAIN_ID) !== profile.chainId) {
    throw new Error(`ASSET_CHAIN_ID=${env.ASSET_CHAIN_ID} does not match NETWORK=${profile.name} (chain ${profile.chainId}).`);
  }
  const manager = env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim();
  if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager)) {
    throw new Error("NETWORK=mainnet requires ASSET_ORACLE_MARKET_MANAGER_ADDRESS (the mainnet AssetOracleMarketManager).");
  }
}
