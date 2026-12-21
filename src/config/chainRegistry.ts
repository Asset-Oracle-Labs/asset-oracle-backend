import { createPublicClient, fallback, http } from "viem";
import { NETWORK, getRpcUrl, type NetworkProfile } from "./network.js";

export type EvmContractSet = {
  marketManager?: `0x${string}`;
  verify?: `0x${string}`;
  quickRounds?: `0x${string}`;
  proposalEscrow?: `0x${string}`;
  positionExchange?: `0x${string}`;
  parlay?: `0x${string}`;
  results?: `0x${string}`;
  /** Rewards pot (AssetOracleRewardsPot) that pays ambassadors and affiliates weekly. Next mainnet version only. */
  rewardsPot?: `0x${string}`;
};

export type EvmTokenConfig = { symbol: string; address: `0x${string}`; decimals: number | null };

export type EvmChainConfig = {
  key: string;
  chainId: number;
  name: string;
  environment: "mainnet" | "testnet";
  rpcUrls: readonly string[];
  explorerUrl: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  confirmations: number;
  enabled: boolean;
  default: boolean;
  contracts: EvmContractSet;
  tokens: Readonly<Record<string, EvmTokenConfig>>;
  deploymentBlocks: Readonly<Record<string, number>>;
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KEY = /^[a-z0-9][a-z0-9-]{1,47}$/;

function address(value: unknown, label: string): `0x${string}` {
  if (typeof value !== "string" || !ADDRESS.test(value)) throw new Error(`Invalid ${label} address in EVM_CHAINS_JSON.`);
  return value as `0x${string}`;
}

function httpsUrl(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`Missing ${label} in EVM_CHAINS_JSON.`);
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error(`Invalid ${label} in EVM_CHAINS_JSON.`); }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) {
    throw new Error(`${label} must use HTTPS (HTTP is allowed only for localhost).`);
  }
  return parsed.toString().replace(/\/$/, "");
}

function parseChain(input: unknown): EvmChainConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Each EVM_CHAINS_JSON entry must be an object.");
  const raw = input as Record<string, unknown>;
  const key = typeof raw.key === "string" ? raw.key.trim().toLowerCase() : "";
  if (!KEY.test(key)) throw new Error("Every EVM chain needs a lowercase key (2-48 characters).");
  const chainId = Number(raw.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`Invalid chainId for ${key}.`);
  const environment = raw.environment;
  if (environment !== "mainnet") throw new Error(`Only mainnet EVM chains are supported by this registry (${key}).`);
  const rpcUrlsRaw = raw.rpcUrls;
  if (!Array.isArray(rpcUrlsRaw) || rpcUrlsRaw.length === 0) throw new Error(`${key} needs at least one RPC URL.`);
  const rpcUrls = rpcUrlsRaw.map((url, i) => httpsUrl(url, `${key}.rpcUrls[${i}]`));
  const native = raw.nativeCurrency as Record<string, unknown> | undefined;
  if (!native || typeof native.name !== "string" || typeof native.symbol !== "string" || !native.name.trim() || !native.symbol.trim()) {
    throw new Error(`${key} needs nativeCurrency.name and nativeCurrency.symbol.`);
  }
  const nativeDecimals = Number(native.decimals ?? 18);
  if (!Number.isInteger(nativeDecimals) || nativeDecimals < 0 || nativeDecimals > 36) throw new Error(`Invalid native currency decimals for ${key}.`);
  const confirmations = Number(raw.confirmations ?? 3);
  if (!Number.isInteger(confirmations) || confirmations < 1 || confirmations > 10000) throw new Error(`Invalid confirmations for ${key}.`);
  const contractsRaw = (raw.contracts ?? {}) as Record<string, unknown>;
  const contracts: Record<string, `0x${string}`> = {};
  for (const [name, value] of Object.entries(contractsRaw)) {
    if (value !== null && value !== undefined && value !== "") contracts[name] = address(value, `${key}.contracts.${name}`);
  }
  const tokensRaw = (raw.tokens ?? {}) as Record<string, unknown>;
  const tokens: Record<string, EvmTokenConfig> = {};
  for (const [symbol, value] of Object.entries(tokensRaw)) {
    if (!value || typeof value !== "object") throw new Error(`Invalid token ${symbol} on ${key}.`);
    const token = value as Record<string, unknown>;
    const decimals = token.decimals === null || token.decimals === undefined ? null : Number(token.decimals);
    if (decimals !== null && (!Number.isInteger(decimals) || decimals < 0 || decimals > 36)) throw new Error(`Invalid decimals for ${key} token ${symbol}.`);
    tokens[symbol.toUpperCase()] = { symbol: symbol.toUpperCase(), address: address(token.address, `${key}.tokens.${symbol}`), decimals };
  }
  const blocksRaw = (raw.deploymentBlocks ?? {}) as Record<string, unknown>;
  const deploymentBlocks: Record<string, number> = {};
  for (const [name, value] of Object.entries(blocksRaw)) {
    const block = Number(value);
    if (!Number.isSafeInteger(block) || block < 0) throw new Error(`Invalid deployment block ${name} for ${key}.`);
    deploymentBlocks[name] = block;
  }
  return {
    key, chainId, name: String(raw.name ?? "").trim() || key,
    environment, rpcUrls, explorerUrl: httpsUrl(raw.explorerUrl, `${key}.explorerUrl`),
    nativeCurrency: { name: native.name, symbol: native.symbol, decimals: nativeDecimals },
    confirmations, enabled: raw.enabled !== false, default: raw.default === true,
    contracts, tokens, deploymentBlocks,
  };
}

/** Parse and validate the complete chain catalogue. Exported for deterministic unit tests. */
export function parseEvmChainRegistry(raw: string): readonly EvmChainConfig[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("EVM_CHAINS_JSON must be valid JSON."); }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("EVM_CHAINS_JSON must be a non-empty JSON array.");
  const chains = parsed.map(parseChain);
  const ids = new Set<number>();
  const keys = new Set<string>();
  for (const chain of chains) {
    if (ids.has(chain.chainId)) throw new Error(`Duplicate EVM chainId ${chain.chainId}.`);
    if (keys.has(chain.key)) throw new Error(`Duplicate EVM chain key ${chain.key}.`);
    ids.add(chain.chainId); keys.add(chain.key);
  }
  const defaults = chains.filter((chain) => chain.default && chain.enabled);
  if (defaults.length !== 1) throw new Error("EVM_CHAINS_JSON must contain exactly one enabled default chain.");
  return chains;
}

function legacyProfile(profile: NetworkProfile): EvmChainConfig {
  return {
    key: profile.name === "testnet" ? "asset-chain-testnet" : "asset-chain",
    chainId: profile.chainId, name: profile.chainName, environment: profile.name,
    rpcUrls: [getRpcUrl(process.env, profile)], explorerUrl: profile.explorerUrl,
    nativeCurrency: { name: profile.nativeSymbol, symbol: profile.nativeSymbol, decimals: 18 },
    confirmations: 3, enabled: true, default: true, contracts: {},
    tokens: { [profile.feeToken.symbol]: { symbol: profile.feeToken.symbol, address: profile.feeToken.address, decimals: profile.feeToken.decimals } },
    deploymentBlocks: {},
  };
}

function loadRegistry(): readonly EvmChainConfig[] {
  const raw = process.env.EVM_CHAINS_JSON?.trim();
  return raw ? parseEvmChainRegistry(raw) : [legacyProfile(NETWORK)];
}

export const EVM_CHAINS = loadRegistry();

export function getEnabledEvmChains(): readonly EvmChainConfig[] {
  return EVM_CHAINS.filter((chain) => chain.enabled);
}

export function getEvmChain(chainId: number): EvmChainConfig | undefined {
  return getEnabledEvmChains().find((chain) => chain.chainId === chainId);
}

export function getDefaultEvmChain(): EvmChainConfig {
  const chain = getEnabledEvmChains().find((item) => item.default);
  if (!chain) throw new Error("No enabled default EVM chain is configured.");
  return chain;
}

/** Create a server-side public client with ordered RPC failover for one allowlisted chain. */
export function createEvmPublicClient(chainId: number) {
  const chain = getEvmChain(chainId);
  if (!chain) throw new Error(`Unsupported or disabled EVM chainId ${chainId}.`);
  return createPublicClient({
    transport: fallback(chain.rpcUrls.map((url) => http(url, { retryCount: 1, retryDelay: 300 }))),
  });
}

/** Fail closed when an RPC endpoint is misconfigured or points at a different network. */
export async function verifyEvmChainRpc(chainId: number): Promise<void> {
  const chain = getEvmChain(chainId);
  if (!chain) throw new Error(`Unsupported or disabled EVM chainId ${chainId}.`);
  const actualChainId = await createEvmPublicClient(chainId).getChainId();
  if (actualChainId !== chain.chainId) {
    throw new Error(`RPC mismatch for ${chain.key}: configured chainId ${chain.chainId}, RPC reports ${actualChainId}.`);
  }
}

/** Public metadata only: never expose server-side RPC URLs or provider credentials. */
export function publicEvmChain(chain: EvmChainConfig) {
  return {
    key: chain.key, chainId: chain.chainId, name: chain.name, environment: chain.environment,
    explorerUrl: chain.explorerUrl, nativeCurrency: chain.nativeCurrency, confirmations: chain.confirmations,
    contracts: chain.contracts, tokens: chain.tokens, deploymentBlocks: chain.deploymentBlocks,
    enabled: chain.enabled, default: chain.default,
  };
}
