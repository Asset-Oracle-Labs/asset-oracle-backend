import { encodeFunctionData, parseUnits } from "viem";
import { NETWORK } from "../config/network.js";
import { ToolError } from "./protocol.js";

/**
 * What a prepare tool hands back. The sign link opens the normal Asset Oracle page with the fields filled in, so the
 * site's own checks (country, responsible play, balance, gas, chain, token approval) still run and the person confirms
 * in their own wallet. Raw transactions are optional and off by default (MCP_RAW_TRANSACTIONS).
 */

export type RawTransaction = { step: string; chainId: number; to: `0x${string}`; data: `0x${string}`; value: "0" };

const ERC20_APPROVE_ABI = [{
  type: "function", name: "approve", stateMutability: "nonpayable",
  inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }],
}] as const;

const STAKE_ABI = [{
  type: "function", name: "stake", stateMutability: "nonpayable",
  inputs: [{ name: "marketId", type: "uint256" }, { name: "yesSide", type: "bool" }, { name: "grossAmount", type: "uint256" }], outputs: [],
}] as const;

const MARKET_PAYOUT_ABI = [
  { type: "function", name: "claim", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }], outputs: [] },
  { type: "function", name: "refundCancelled", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }], outputs: [] },
  { type: "function", name: "finalizeMarket", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }], outputs: [] },
] as const;

export const QUICK_ROUNDS_ABI = [
  { type: "function", name: "getRound", stateMutability: "view", inputs: [{ name: "round", type: "uint64" }], outputs: [
    { name: "upPool", type: "uint256" }, { name: "downPool", type: "uint256" }, { name: "roundFeeBps", type: "uint256" },
    { name: "startPrice", type: "uint256" }, { name: "startSource", type: "uint8" }, { name: "endPrice", type: "uint256" },
    { name: "endSource", type: "uint8" }, { name: "state", type: "uint8" },
  ] },
  { type: "function", name: "positionOf", stateMutability: "view", inputs: [{ name: "round", type: "uint64" }, { name: "account", type: "address" }],
    outputs: [{ name: "amount", type: "uint256" }, { name: "up", type: "bool" }, { name: "claimed", type: "bool" }] },
  { type: "function", name: "claimableOf", stateMutability: "view", inputs: [{ name: "round", type: "uint64" }, { name: "account", type: "address" }],
    outputs: [{ name: "payout", type: "uint256" }, { name: "fee", type: "uint256" }, { name: "refund", type: "bool" }] },
  { type: "function", name: "bet", stateMutability: "nonpayable", inputs: [{ name: "round", type: "uint64" }, { name: "up", type: "bool" }, { name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "claim", stateMutability: "nonpayable", inputs: [{ name: "rounds", type: "uint64[]" }], outputs: [] },
] as const;

/** Quick Rounds: a round is named by its lock time; bets are taken in the five minutes before it. */
export const QUICK_ROUND_SECONDS = 300;
export const QUICK_BET_MIN = 1;
export const QUICK_BET_MAX = 100;
/** The site's own cap for one stake on a market, kept here so an agent can't prepare more than a person could type. */
export const STAKE_MAX = 1_000_000;
/** The site's minimum stake on a market. */
export const STAKE_MIN = 2;
/** The market contract's trading fee (1%), charged on top of the stake and rounded up, as the contract does. */
export const TRADING_FEE_BPS = 100n;

/** Pure: stake plus the 1% trading fee, the amount the token approval must cover. */
export function stakeTotalWithFee(units: bigint): bigint {
  return units + (units * TRADING_FEE_BPS + 9_999n) / 10_000n;
}

/** Lock time (unix seconds) of the round taking bets at `nowMs`. */
export function bettingRound(nowMs: number): number {
  return Math.floor(nowMs / 1000 / QUICK_ROUND_SECONDS) * QUICK_ROUND_SECONDS + QUICK_ROUND_SECONDS;
}

/**
 * Pure: a token amount typed by a person or an agent ("10", "2.5") as the token's smallest unit.
 * Refuses anything that isn't a plain positive decimal with at most `decimals` places, or is outside [min, max].
 */
export function parseTokenAmount(raw: string, decimals: number, min: number, max: number, symbol: string): bigint {
  const text = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new ToolError(`Amount must be a plain number of ${symbol}, such as 10 or 2.5.`);
  const places = text.includes(".") ? text.split(".")[1].length : 0;
  if (places > decimals) throw new ToolError(`${symbol} has ${decimals} decimal places; use at most that many.`);
  const value = Number(text);
  if (value < min || value > max) throw new ToolError(`Amount must be between ${min} and ${max.toLocaleString("en-US")} ${symbol}.`);
  return parseUnits(text, decimals);
}

export function link(siteUrl: string, path: string, params: Record<string, string | undefined>): string {
  const url = new URL(path, `${siteUrl}/`);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  // Tells the site the fields came from an AI assistant, so it says so above them.
  url.searchParams.set("via", "agent");
  return url.toString();
}

/** The `chain` a link carries: left out on the network's own chain, so those links stay as they were. */
export function chainParam(chainId: number | undefined, ownChainId: number = NETWORK.chainId): string | undefined {
  return chainId === undefined || chainId === ownChainId ? undefined : String(chainId);
}

export function stakeLink(siteUrl: string, marketId: string, side: "YES" | "NO", amount: string, chainId?: number): string {
  return link(siteUrl, `/markets/${encodeURIComponent(marketId)}`, { side: side.toLowerCase(), amount, chain: chainParam(chainId) });
}

export function claimLink(siteUrl: string, marketId: string, chainId?: number): string {
  return link(siteUrl, "/claims", { market: marketId, chain: chainParam(chainId) });
}

export function quickRoundsLink(siteUrl: string, asset: string, direction?: "UP" | "DOWN", amount?: string, tab?: "mine"): string {
  return link(siteUrl, "/markets/quick-rounds", { asset: asset.toLowerCase(), dir: direction?.toLowerCase(), amount, tab });
}

export function testFundsLink(siteUrl: string): string {
  return link(siteUrl, "/portfolio", {});
}

export function marketPageLink(siteUrl: string, marketId: string, chainId?: number): string {
  const url = new URL(`/markets/${encodeURIComponent(marketId)}`, `${siteUrl}/`);
  const chain = chainParam(chainId);
  if (chain) url.searchParams.set("chain", chain);
  return url.toString();
}

export function stakeTransactions(input: { chainId: number; token: `0x${string}`; manager: `0x${string}`; marketId: string; side: "YES" | "NO"; units: bigint }): RawTransaction[] {
  return [
    {
      step: "Allow the market contract to take the stake (skip if the allowance already covers it)",
      chainId: input.chainId, to: input.token, value: "0",
      data: encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: "approve", args: [input.manager, stakeTotalWithFee(input.units)] }),
    },
    {
      step: `Stake on ${input.side}`,
      chainId: input.chainId, to: input.manager, value: "0",
      data: encodeFunctionData({ abi: STAKE_ABI, functionName: "stake", args: [BigInt(input.marketId), input.side === "YES", input.units] }),
    },
  ];
}

export function payoutTransactions(input: { chainId: number; manager: `0x${string}`; marketId: string; finalizeFirst: boolean; refund: boolean }): RawTransaction[] {
  const id = BigInt(input.marketId);
  const steps: RawTransaction[] = [];
  if (input.finalizeFirst) {
    steps.push({ step: "Finalize the market (its challenge period is over)", chainId: input.chainId, to: input.manager, value: "0",
      data: encodeFunctionData({ abi: MARKET_PAYOUT_ABI, functionName: "finalizeMarket", args: [id] }) });
  }
  steps.push({
    step: input.refund ? "Take the refund" : "Claim the winnings",
    chainId: input.chainId, to: input.manager, value: "0",
    data: encodeFunctionData({ abi: MARKET_PAYOUT_ABI, functionName: input.refund ? "refundCancelled" : "claim", args: [id] }),
  });
  return steps;
}

export function quickBetTransactions(input: { chainId: number; token: `0x${string}`; contract: `0x${string}`; round: number; direction: "UP" | "DOWN"; units: bigint }): RawTransaction[] {
  return [
    {
      step: "Allow the Quick Rounds contract to take the bet (skip if the allowance already covers it)",
      chainId: input.chainId, to: input.token, value: "0",
      data: encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: "approve", args: [input.contract, input.units] }),
    },
    {
      step: `Bet ${input.direction} on the round that locks at ${new Date(input.round * 1000).toISOString()} (send before then)`,
      chainId: input.chainId, to: input.contract, value: "0",
      data: encodeFunctionData({ abi: QUICK_ROUNDS_ABI, functionName: "bet", args: [BigInt(input.round), input.direction === "UP", input.units] }),
    },
  ];
}

export function quickClaimTransactions(input: { chainId: number; contract: `0x${string}`; rounds: readonly number[] }): RawTransaction[] {
  return [{
    step: `Collect ${input.rounds.length} finished round${input.rounds.length === 1 ? "" : "s"}`,
    chainId: input.chainId, to: input.contract, value: "0",
    data: encodeFunctionData({ abi: QUICK_ROUNDS_ABI, functionName: "claim", args: [input.rounds.map((round) => BigInt(round))] }),
  }];
}
