import { proposalFeeAtomic } from "../config/network.js";
import type { FeeTokenSymbol, SubmissionNetwork } from "../config/network.js";
import { getPaidSubmissionConfig, type PaidSubmissionConfig } from "./paidSubmissionConfig.js";

export type SubmissionQuote = {
  network: SubmissionNetwork;
  chainId: number;
  token: FeeTokenSymbol;
  tokenAddress: `0x${string}`;
  tokenDecimals: number;
  amountAtomic: string;
  usdValue: "10.00";
  issuedAtMs: number;
  expiresAtMs: number;
  rateSource: string;
};

const QUOTE_TTL_MS = 2 * 60 * 1000;

/** Creates an exact 10-token quote (10 * 10^decimals atomic units) for the configured network's fee token. */
export function createPaidSubmissionQuote(input: {
  token: FeeTokenSymbol;
  nowMs?: number;
  config?: PaidSubmissionConfig;
}): SubmissionQuote {
  const nowMs = input.nowMs ?? Date.now();
  const config = input.config ?? getPaidSubmissionConfig();
  if (!config.enabled) throw new Error("Paid submissions are disabled or incompletely configured.");
  const tokenConfig = config.token;
  if (!tokenConfig || tokenConfig.symbol !== input.token) {
    throw new Error(`Only ${tokenConfig?.symbol ?? "the configured fee token"} is accepted for proposal fees on this network.`);
  }
  if (tokenConfig.decimals === null) {
    throw new Error(`Verified ${tokenConfig.symbol} decimals are required.`);
  }

  return {
    network: config.network,
    chainId: config.chainId,
    token: tokenConfig.symbol,
    tokenAddress: tokenConfig.address,
    tokenDecimals: tokenConfig.decimals,
    amountAtomic: proposalFeeAtomic(tokenConfig.decimals).toString(),
    usdValue: "10.00",
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + QUOTE_TTL_MS,
    rateSource: `fixed-${tokenConfig.symbol.toLowerCase()}-${config.network.toLowerCase()}-fee`,
  };
}
