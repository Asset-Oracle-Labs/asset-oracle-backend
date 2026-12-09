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
  /** Gas token symbol, e.g. RWA on Asset Chain. */
  nativeSymbol: string;
  /** True when CUSTOM_CHAIN_* points this deployment at a chain other than Asset Chain. */
  customChain: boolean;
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
    nativeSymbol: "RWA",
    customChain: false,
    workerKey: "enugu",
    feeToken: {
      symbol: "USDC",
      address: "0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF",
      decimals: 6,
      stablecoinIndex: 0,
    },
    proposalFeeWholeTokens: 10n,
    defaultStatsIndexerStartBlock: 4_502_688n,
    // Testnet is served only from testnet.assetoracleapp.xyz. assetoracleapp.xyz belongs to mainnet;
    // the Render (asset-oracle-bzmn.onrender.com, asset-oracle.onrender.com) and Vercel addresses
    // were removed in the November 2026 audit. FRONTEND_URL can still add an address if needed.
    corsOrigins: [
      "https://testnet.assetoracleapp.xyz",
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
    nativeSymbol: "RWA",
    customChain: false,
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

/** Asset Chain IDs: these never take a CUSTOM_CHAIN_* override (use the built-in profiles). */
const ASSET_CHAIN_IDS = new Set([42420, 42421]);
const REQUIRED_CUSTOM_KEYS = [
  "CUSTOM_CHAIN_ID", "CUSTOM_CHAIN_NAME", "CUSTOM_CHAIN_RPC_URL", "CUSTOM_CHAIN_EXPLORER_URL",
  "CUSTOM_CHAIN_FEE_TOKEN_ADDRESS", "CUSTOM_CHAIN_FEE_TOKEN_SYMBOL", "CUSTOM_CHAIN_SITE_URLS",
] as const;

/**
 * Second-chain readiness. With no CUSTOM_CHAIN_* variables set, the Asset Chain profile is returned unchanged.
 * Setting CUSTOM_CHAIN_ID points this deployment at another EVM chain; every required variable must then be set,
 * or start-up fails (never a half-configured chain). NETWORK still decides testnet or mainnet behaviour.
 */
export function applyCustomChain(profile: NetworkProfile, env: NodeJS.ProcessEnv = process.env): NetworkProfile {
  const read = (key: string) => env[key]?.trim() || "";
  const anySet = Object.keys(env).some((key) => key.startsWith("CUSTOM_CHAIN_") && read(key));
  if (!anySet) return profile;
  const missing = REQUIRED_CUSTOM_KEYS.filter((key) => !read(key));
  if (missing.length) throw new Error(`Custom chain is incomplete; set ${missing.join(", ")}.`);
  const chainId = Number(read("CUSTOM_CHAIN_ID"));
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("CUSTOM_CHAIN_ID must be a positive whole number.");
  if (ASSET_CHAIN_IDS.has(chainId)) throw new Error("CUSTOM_CHAIN_ID is an Asset Chain ID; remove the CUSTOM_CHAIN_* variables instead.");
  const urls = ["CUSTOM_CHAIN_RPC_URL", "CUSTOM_CHAIN_EXPLORER_URL"].map((key) => {
    const value = read(key).replace(/\/$/, "");
    if (!/^https:\/\/[^\s]+$/.test(value)) throw new Error(`${key} must be an https:// address.`);
    return value;
  });
  const address = read("CUSTOM_CHAIN_FEE_TOKEN_ADDRESS");
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("CUSTOM_CHAIN_FEE_TOKEN_ADDRESS must be a 0x address.");
  const symbol = read("CUSTOM_CHAIN_FEE_TOKEN_SYMBOL").toUpperCase();
  if (symbol !== "USDC" && symbol !== "USDT") throw new Error("CUSTOM_CHAIN_FEE_TOKEN_SYMBOL must be USDC or USDT.");
  const origins = read("CUSTOM_CHAIN_SITE_URLS").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean);
  if (!origins.length || origins.some((o) => !/^https:\/\/[^\s/]+$/.test(o))) {
    throw new Error("CUSTOM_CHAIN_SITE_URLS must be https:// site addresses, separated by commas.");
  }
  const name = read("CUSTOM_CHAIN_NAME");
  return {
    ...profile,
    chainId,
    chainName: name,
    label: `${name} ${profile.name}`,
    defaultRpcUrl: urls[0],
    explorerUrl: urls[1],
    nativeSymbol: read("CUSTOM_CHAIN_NATIVE_SYMBOL") || "ETH",
    customChain: true,
    // A dedicated worker-state namespace prevents a custom chain from sharing cursors with Asset Chain.
    workerKey: `chain-${chainId}`,
    feeToken: {
      symbol,
      address: address as `0x${string}`,
      // Always read on-chain at start-up on a new chain; never assumed.
      decimals: null,
      stablecoinIndex: symbol === "USDC" ? 0 : 1,
    },
    // The indexer must be told the new manager's deployment block (ASSET_ORACLE_INDEXER_START_BLOCK).
    defaultStatsIndexerStartBlock: null,
    corsOrigins: origins,
  };
}

export function getNetworkProfile(env: NodeJS.ProcessEnv = process.env): NetworkProfile {
  return applyTestnetToken(applyCustomChain(NETWORK_PROFILES[resolveNetworkName(env)], env), env);
}

/**
 * Testnet only: TESTNET_FEE_TOKEN_ADDRESS switches the testnet to our own Asset Oracle Test USDC (tUSDC, 6 decimals,
 * free 100-a-day claim), because Asset Chain's test USDC is hard for testers to get. Ignored on mainnet and on a
 * custom chain; an invalid value stops start-up.
 */
export function applyTestnetToken(profile: NetworkProfile, env: NodeJS.ProcessEnv = process.env): NetworkProfile {
  const raw = env.TESTNET_FEE_TOKEN_ADDRESS?.trim();
  if (profile.name !== "testnet" || profile.customChain) return profile;
  const canonical = "0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF";
  if (raw && raw.toLowerCase() !== canonical.toLowerCase()) throw new Error(`TESTNET_FEE_TOKEN_ADDRESS must be canonical tUSDC: ${canonical}.`);
  return { ...profile, feeToken: { ...profile.feeToken, address: canonical, decimals: 6 } };
}

/** The profile for this process. */
export const NETWORK: NetworkProfile = getNetworkProfile();

/** RPC URL for this deployment: ASSET_CHAIN_RPC_URL overrides the profile default (Asset Chain only; a custom chain uses CUSTOM_CHAIN_RPC_URL). */
export function getRpcUrl(env: NodeJS.ProcessEnv = process.env, profile: NetworkProfile = NETWORK): string {
  if (profile.customChain) return profile.defaultRpcUrl;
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
  if (profile.customChain) {
    const manager = env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim();
    if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager)) {
      throw new Error(`A custom chain (${profile.chainName}) requires ASSET_ORACLE_MARKET_MANAGER_ADDRESS for that chain.`);
    }
  }
  if (profile.name !== "mainnet") return;
  if (env.ASSET_CHAIN_ID?.trim() && Number(env.ASSET_CHAIN_ID) !== profile.chainId) {
    throw new Error(`ASSET_CHAIN_ID=${env.ASSET_CHAIN_ID} does not match NETWORK=${profile.name} (chain ${profile.chainId}).`);
  }
  const manager = env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim();
  if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager)) {
    throw new Error("NETWORK=mainnet requires ASSET_ORACLE_MARKET_MANAGER_ADDRESS (the mainnet AssetOracleMarketManager).");
  }
}
