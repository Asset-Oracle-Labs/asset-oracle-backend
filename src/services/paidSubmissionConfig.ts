import { getAddress, isAddress } from "viem";
import { getNetworkProfile, type FeeTokenSymbol, type SubmissionNetwork } from "../config/network.js";
import { getFeeTokenDecimals } from "./feeToken.js";

/** Approved Asset Chain Enugu testnet USDC address confirmed by the project preflight. */
export const ASSET_ORACLE_TESTNET_TUSDC_ADDRESS =
  getAddress("0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF");

export type PaidSubmissionTokenConfig = {
  symbol: FeeTokenSymbol;
  address: `0x${string}`;
  /** null until read on-chain; a null value keeps paid submissions disabled. */
  decimals: number | null;
};

export type PaidSubmissionConfig = {
  enabled: boolean;
  network: SubmissionNetwork;
  chainId: number;
  rpcUrl: string;
  treasuryAddress: `0x${string}` | null;
  escrowAddress: `0x${string}` | null;
  token: PaidSubmissionTokenConfig;
  disabledReasons: string[];
};

/**
 * Fail-closed configuration for the network selected by NETWORK (default testnet).
 * The fee token is pinned per network; the payment verifier also checks on-chain decimals.
 * Secrets are read from network-prefixed variables, e.g.
 * ASSET_ORACLE_TESTNET_PAID_SUBMISSION_TREASURY_ADDRESS / ASSET_ORACLE_MAINNET_PAID_SUBMISSION_TREASURY_ADDRESS.
 */
export function getPaidSubmissionConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { feeTokenDecimals?: number | null } = {},
): PaidSubmissionConfig {
  const profile = getNetworkProfile(env);
  const prefix = profile.envPrefix;
  const treasuryRaw = env[`ASSET_ORACLE_${prefix}_PAID_SUBMISSION_TREASURY_ADDRESS`]?.trim();
  const treasuryAddress = treasuryRaw && isAddress(treasuryRaw) ? getAddress(treasuryRaw) : null;
  const escrowRaw = env[`ASSET_ORACLE_${prefix}_PAID_SUBMISSION_ESCROW_ADDRESS`]?.trim();
  const escrowAddress = escrowRaw && isAddress(escrowRaw) ? getAddress(escrowRaw) : null;
  const rpcUrl = env[`ASSET_ORACLE_${prefix}_RPC_URL`]?.trim() || profile.defaultRpcUrl;
  const decimals = options.feeTokenDecimals !== undefined
    ? options.feeTokenDecimals
    : profile.feeToken.decimals ?? getFeeTokenDecimals();
  const kind = profile.name === "mainnet" ? "Mainnet" : "Testnet";
  const disabledReasons: string[] = [];

  if (env[`ASSET_ORACLE_PAID_SUBMISSIONS_${prefix}_ENABLED`] !== "true") {
    disabledReasons.push(`${kind} paid submissions are not explicitly enabled.`);
  }
  if (!treasuryAddress) disabledReasons.push(`${kind} paid-submission Treasury address is not configured.`);
  if (!escrowAddress) disabledReasons.push(`${kind} manual proposal escrow address is not configured.`);
  if (!rpcUrl.startsWith("https://")) disabledReasons.push(`${kind} RPC must use HTTPS.`);
  if (decimals === null) disabledReasons.push(`${profile.feeToken.symbol} decimals have not been read on-chain yet.`);

  return {
    enabled: disabledReasons.length === 0,
    network: profile.submissionNetwork,
    chainId: profile.chainId,
    rpcUrl,
    treasuryAddress,
    escrowAddress,
    token: { symbol: profile.feeToken.symbol, address: getAddress(profile.feeToken.address), decimals },
    disabledReasons,
  };
}
