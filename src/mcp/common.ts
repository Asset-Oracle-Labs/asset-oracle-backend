import { z } from "zod";
import { formatUnits, getAddress, isAddress } from "viem";
import { NETWORK } from "../config/network.js";
import { createEvmPublicClient, getDefaultEvmChain, getEnabledEvmChains, getEvmChain, publicEvmChain } from "../config/chainRegistry.js";
import { currentManager } from "../services/crowdOdds.js";
import { getFeeTokenDecimals } from "../services/feeToken.js";
import { getPublishedMarketByOnchainId, getPublishedMarketByOnchainIdForChain, listPublishedMarkets, listPublishedMarketsForChain } from "../services/marketStore.js";
import { getPlaySettings, stakeAllowed, stakedToday } from "../services/responsiblePlay.js";
import { ToolError, type ToolContext } from "./protocol.js";
import { ERC20_ALLOWANCE_ABI, type RawTransaction } from "./actions.js";

/** Helpers and input schemas shared by the MCP tool files. */

export const MARKET_ABI = [
  { type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" }, { name: "stablecoin", type: "uint8" },
    { name: "question", type: "string" }, { name: "resolutionRules", type: "string" }, { name: "evidenceSource", type: "string" },
    { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" }, { name: "resolvedAt", type: "uint64" },
    { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" }, { name: "totalStaked", type: "uint256" },
    { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" }, { name: "evidenceHash", type: "bytes32" },
  ] }] },
  { type: "function", name: "positions", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }, { name: "user", type: "address" }],
    outputs: [{ name: "yes", type: "uint256" }, { name: "no", type: "uint256" }, { name: "claimed", type: "bool" }] },
] as const;

/**
 * Contract status numbers (Markets V5 and V6 share them). V5 and V6 never use DISPUTED or ARBITRATION: a market stays
 * CLOSED while Asset Oracle Verify decides its result, then becomes SETTLED (or REFUNDABLE / CANCELLED).
 */
export const STATUS_NAMES = ["OPEN", "CLOSED", "DISPUTED", "SETTLED", "REFUNDABLE", "CANCELLED", "ARBITRATION"] as const;
export const PAYABLE_STATUSES = [3, 4, 5];
export const OUTCOME_NAMES = ["UNRESOLVED", "YES", "NO", "INVALID"] as const;
export const QUICK_STATES = ["NONE", "BETTING", "LIVE", "WAITING_FOR_PRICE", "UP_WON", "DOWN_WON", "REFUND"] as const;

export const marketIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/, "Use the market's number, such as 42.").describe("The market's number, as list_markets shows it.");
export const walletSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Use a 0x wallet address.").describe("A wallet address (0x...). Public information only; no signature is needed.");
export const amountSchema = z.string().max(24).describe("Amount in the settlement token, as a plain number such as \"10\" or \"2.5\".");
export const chainIdSchema = z.number().int().positive().optional().describe("Chain ID. Leave out for the default chain.");

export function token() {
  const decimals = getFeeTokenDecimals();
  if (decimals === null) throw new ToolError(`${NETWORK.feeToken.symbol} is not verified on ${NETWORK.label} yet, so amounts can't be prepared. Try again shortly.`);
  return { symbol: NETWORK.feeToken.symbol, address: NETWORK.feeToken.address, decimals };
}

export function chainFor(chainId: number | undefined) {
  const chain = chainId === undefined ? getDefaultEvmChain() : getEvmChain(chainId);
  if (!chain) {
    const known = getEnabledEvmChains().map((item) => `${item.name} (${item.chainId})`).join(", ");
    throw new ToolError(`Chain ${chainId} isn't available here. Use one of: ${known}.`);
  }
  return chain;
}

/** The chain an action is prepared on, for tools that take one. */
export const actionChainIdSchema = z.number().int().positive().optional()
  .describe("The chain to act on. Mainnet: 42420 Asset Chain (the default), 56 BNB Smart Chain or 8453 Base. Leave out for the default chain. Markets and positions on one chain are separate from the others.");

/**
 * The chain an action is prepared on. Mainnet runs Asset Chain, BNB Smart Chain and Base, each with its own contracts
 * and USDT; the sign link names the chain so the site asks the wallet to switch to it. Testnet has its one chain.
 */
export function actionChain(chainId: number | undefined) {
  const chain = chainFor(chainId);
  if (!actionChainAllowed(chain, NETWORK)) throw new ToolError(`Actions can be prepared on ${NETWORK.chainName} (${NETWORK.chainId}) only here.`);
  const manager = currentManager(chain.chainId);
  if (!manager) throw new ToolError(`The market contract isn't configured on ${chain.name}.`);
  return { chain, manager };
}

/** Pure: mainnet acts on any of its enabled mainnet chains; testnet and custom networks only on their own chain. */
export function actionChainAllowed(chain: { chainId: number; environment: string }, network: { name: string; chainId: number }): boolean {
  if (chain.chainId === network.chainId) return true;
  return network.name === "mainnet" && chain.environment === "mainnet";
}

/** The settlement token on an action's chain: the verified token on the default chain, the chain's own USDT elsewhere. */
export function actionToken(chain: { chainId: number; name: string; tokens: Readonly<Record<string, { address: string; decimals: number | null }>> }) {
  if (chain.chainId === NETWORK.chainId) return token();
  const symbol = NETWORK.feeToken.symbol;
  const listed = chain.tokens[symbol.toUpperCase()];
  if (!listed || listed.decimals === null || !isAddress(listed.address)) throw new ToolError(`${symbol} isn't set up on ${chain.name} yet, so amounts can't be prepared there.`);
  return { symbol, address: getAddress(listed.address), decimals: listed.decimals };
}

/** Decimals of the settlement token on a chain, for reads that report amounts in its smallest unit. */
export function tokenDecimalsOn(chain: { chainId: number; tokens: Readonly<Record<string, { decimals: number | null }>> }): number | null {
  if (chain.chainId === NETWORK.chainId) return getFeeTokenDecimals();
  return chain.tokens[NETWORK.feeToken.symbol.toUpperCase()]?.decimals ?? null;
}

/** Tells the agent, when an action is on another chain than the default, that the person's wallet will be asked to switch. */
export function switchNote(chain: { chainId: number; name: string; nativeCurrency: { symbol: string } }): { chainNote?: string } {
  if (chain.chainId === NETWORK.chainId) return {};
  return { chainNote: `This is on ${chain.name}. The link asks the person to switch their wallet to ${chain.name} before they confirm. Gas there is paid in ${chain.nativeCurrency.symbol}.` };
}

/**
 * Published markets on a chain. Mainnet keeps one publication list per chain; testnet has one chain and keeps its
 * markets on the proposals themselves (the per-chain list only accepts mainnet chains).
 */
export async function marketsOn(chain: { chainId: number; environment: string }, limit: number, category?: string) {
  if (chain.environment === "mainnet") return listPublishedMarketsForChain({ chainId: chain.chainId, limit, ...(category ? { category } : {}) });
  if (chain.chainId !== NETWORK.chainId) return [];
  return listPublishedMarkets({ limit, ...(category ? { category } : {}) });
}

export async function marketOn(chain: { chainId: number; environment: string }, marketId: string) {
  if (chain.environment === "mainnet") return getPublishedMarketByOnchainIdForChain({ chainId: chain.chainId, marketId });
  return chain.chainId === NETWORK.chainId ? getPublishedMarketByOnchainId(marketId) : undefined;
}

/** A chain as agents see it: the contracts that matter, including ones set by the older single-chain settings. */
export function chainForAgents(chain: ReturnType<typeof getEnabledEvmChains>[number]) {
  const { deploymentBlocks: _blocks, ...rest } = publicEvmChain(chain);
  const manager = currentManager(chain.chainId);
  return { ...rest, contracts: { ...rest.contracts, ...(manager && !rest.contracts.marketManager ? { marketManager: manager } : {}) } };
}

export function money(units: bigint, decimals: number): string {
  return formatUnits(units, decimals);
}

export async function readMarket(chainId: number, manager: `0x${string}`, marketId: string) {
  try {
    return await createEvmPublicClient(chainId).readContract({ address: manager, abi: MARKET_ABI, functionName: "getMarket", args: [BigInt(marketId)] });
  } catch {
    throw new ToolError(`Market ${marketId} couldn't be read on-chain. Check the number with list_markets.`);
  }
}

/** Stops a stake a wallet's own daily limit or break forbids, without saying which (as the site does). */
export async function checkPlaySettings(wallet: string, amount: number, decimals: number) {
  const settings = await getPlaySettings(wallet);
  if (settings.dailyLimit === null && settings.coolOffUntil === null && settings.excludedUntil === null) return;
  const check = stakeAllowed(settings, await stakedToday(wallet, decimals), amount);
  if (!check.ok) throw new ToolError("This wallet has a daily limit or a break in place, so this can't be prepared now. The wallet's owner can see the details under Portfolio, Responsible play.");
}

/** Said with every result that carries unsigned transactions. */
export const TRANSACTIONS_NOTE = "transactions are unsigned and for transactionsFor only. This server sent nothing and never sends anything. "
  + "Only the person's own wallet, or a wallet they set up and control for their agent, signs them: if you don't hold such a wallet, give the person the signLink instead. "
  + "Send them in order on chainId from transactionsFor, waiting for each to confirm before the next. A step of kind approval allows exactly the amount shown; "
  + "it is left out when the wallet's allowance already covers it. The site's country check only runs on the signLink, so the person is responsible for using Asset Oracle only where it is offered. "
  + "Prices, pools and orders can move before they are sent: prepare again if one fails, rather than resending.";

const LINK_ONLY_STEP = "Give the person the signLink. It opens Asset Oracle with everything filled in, and they confirm in their own wallet. Nothing has been sent.";
const WITH_TRANSACTIONS_STEP = "Give the person the signLink, the default way to confirm. If the person's own wallet or an agent wallet they control signs directly instead, it signs transactions in order. Nothing has been sent.";

type AllowanceReader = (chainId: number, token: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`) => Promise<bigint | null>;

async function readAllowance(chainId: number, tokenAddress: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`): Promise<bigint | null> {
  try {
    return await createEvmPublicClient(chainId).readContract({ address: tokenAddress, abi: ERC20_ALLOWANCE_ABI, functionName: "allowance", args: [owner, spender] });
  } catch {
    return null;
  }
}

/**
 * The transactions a wallet still has to send: an approval the wallet's current allowance already covers is left out.
 * An allowance that can't be read keeps the approval, so nothing is ever left out by mistake.
 */
export async function withoutCoveredApprovals(steps: readonly RawTransaction[], owner: `0x${string}`, read: AllowanceReader = readAllowance): Promise<RawTransaction[]> {
  const kept: RawTransaction[] = [];
  for (const step of steps) {
    if (step.approves) {
      const current = await read(step.chainId, step.approves.token, owner, step.approves.spender);
      if (current !== null && current >= BigInt(step.approves.amount)) continue;
    }
    kept.push(step);
  }
  return kept;
}

/**
 * A prepare tool's result. The signLink is always there. With unsigned transactions switched on
 * (context.rawTransactions) and the person's wallet given, the result also carries `transactions` for that wallet;
 * the wallet is needed so its play limits and caps have been checked and its allowance can be read. Without a wallet,
 * `transactionsNote` says how to get them. `validUntil` (unix seconds) is when the transactions stop working.
 */
export async function signed(
  context: ToolContext,
  value: Record<string, unknown>,
  transactions: () => RawTransaction[],
  wallet: string | null | undefined,
  options: { validUntil?: number; read?: AllowanceReader } = {},
): Promise<Record<string, unknown>> {
  if (!context.rawTransactions) return { ...value, nextStep: LINK_ONLY_STEP };
  if (!wallet || !isAddress(wallet, { strict: false })) {
    return {
      ...value,
      transactionsNote: "Unsigned transactions are available for this action: call this tool again with the person's wallet as wallet to get them for that wallet. The signLink works without it.",
      nextStep: LINK_ONLY_STEP,
    };
  }
  const from = getAddress(wallet);
  const steps = await withoutCoveredApprovals(transactions(), from, options.read);
  return {
    ...value,
    transactionsFor: from,
    transactions: steps.map((step) => ({ ...step, from })),
    ...(options.validUntil !== undefined ? { transactionsValidUntil: new Date(options.validUntil * 1000).toISOString() } : {}),
    transactionsNote: TRANSACTIONS_NOTE,
    nextStep: WITH_TRANSACTIONS_STEP,
  };
}
