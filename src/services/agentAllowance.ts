import {
  createWalletClient, decodeAbiParameters, defineChain, encodeAbiParameters, fallback, getAddress, http, isAddress, recoverTypedDataAddress,
  type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createEvmPublicClient, getEvmChain, type EvmChainConfig } from "../config/chainRegistry.js";

/**
 * Agent allowances (live on Asset Chain mainnet since 26 Dec 2026): a person grants their own AI agent's key an allowance on
 * the AssetOracleAgentAllowance contract; the agent signs each action (an EIP-712 "intent"); Asset Oracle's rules
 * service checks it as the site would check the person's own action and countersigns; a relayer sends both
 * signatures, paying the gas. Neither key can act alone, and the contract enforces the person's limits.
 *
 * Settings, per chain (all optional; with none set, the agent-allowance tools say it isn't switched on):
 *   EVM_CHAINS_JSON contracts.agentAllowance       the contract on that chain
 *   AGENT_RULES_SIGNER_PRIVATE_KEY_<chainId>       the countersigning key (the contract's rulesSigner)
 *   AGENT_RELAYER_PRIVATE_KEY_<chainId>            a gas-only wallet that sends intents; it never holds USDT
 * These keys belong on the API service, never on the bot service that holds the market keys (audit N4).
 */

export const AGENT_ACTIONS = ["STAKE", "QUICK_BET", "PLACE_BUY", "PLACE_SELL", "FILL_SELL", "FILL_BUY", "CANCEL_ORDER", "PARLAY"] as const;
export type AgentAction = typeof AGENT_ACTIONS[number];
export const actionNumber = (action: AgentAction) => AGENT_ACTIONS.indexOf(action);

export const AGENT_ALLOWANCE_ABI = [
  { type: "function", name: "allowanceOf", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "agent", type: "address" }], outputs: [
    { name: "limits", type: "tuple", components: [
      { name: "dailyBudget", type: "uint128" }, { name: "perAction", type: "uint128" }, { name: "perMarket", type: "uint128" },
      { name: "actions", type: "uint32" }, { name: "maxActionsPerDay", type: "uint32" }, { name: "validUntil", type: "uint64" },
      { name: "minSellPriceBps", type: "uint16" }, { name: "maxBuyPriceBps", type: "uint16" },
    ] },
    { name: "usable", type: "bool" }, { name: "grantId", type: "uint64" }, { name: "spentToday", type: "uint256" }, { name: "actionsToday", type: "uint256" },
    { name: "epoch", type: "uint64" },
  ] },
  { type: "function", name: "ceiling", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "rulesSigner", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "nonceUsed", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "nonce", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [
    { name: "intent", type: "tuple", components: [
      { name: "user", type: "address" }, { name: "agent", type: "address" }, { name: "action", type: "uint8" }, { name: "marketId", type: "uint256" },
      { name: "data", type: "bytes" }, { name: "maxSpend", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint64" },
      { name: "epoch", type: "uint64" }, { name: "grantId", type: "uint64" },
    ] },
    { name: "agentSignature", type: "bytes" }, { name: "rulesSignature", type: "bytes" },
  ], outputs: [] },
] as const;

export const INTENT_TYPES = {
  Intent: [
    { name: "user", type: "address" }, { name: "agent", type: "address" }, { name: "action", type: "uint8" },
    { name: "marketId", type: "uint256" }, { name: "data", type: "bytes" }, { name: "maxSpend", type: "uint256" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint64" },
    // The grant the intent belongs to: a revoke followed by a new grant leaves earlier intents unusable.
    { name: "epoch", type: "uint64" }, { name: "grantId", type: "uint64" },
  ],
} as const;

export type Intent = {
  user: Address; agent: Address; action: number; marketId: bigint; data: Hex; maxSpend: bigint; nonce: bigint; deadline: bigint;
  epoch: bigint; grantId: bigint;
};

/** How long a prepared intent stays valid: long enough for an agent to sign it, short enough not to linger. */
export const INTENT_LIFETIME_SECONDS = 10 * 60;
/** The furthest ahead a submitted intent's deadline may be. Anything later is refused before countersigning. */
export const MAX_INTENT_AHEAD_SECONDS = 15 * 60;

/** Pure: why an intent's deadline can't be countersigned at `nowMs`, or null when it is fine. */
export function deadlineProblem(deadline: bigint, nowMs: number): string | null {
  const now = Math.floor(nowMs / 1000);
  if (Number(deadline) <= now) return "This intent has expired. Prepare it again.";
  if (Number(deadline) > now + MAX_INTENT_AHEAD_SECONDS) return "This intent's deadline is too far ahead. Prepare it again with prepare_agent_action.";
  return null;
}

const DATA_TYPES: Record<AgentAction, readonly { type: string }[]> = {
  STAKE: [{ type: "bool" }, { type: "uint256" }],
  QUICK_BET: [{ type: "address" }, { type: "uint64" }, { type: "bool" }, { type: "uint256" }],
  PLACE_BUY: [{ type: "bool" }, { type: "uint256" }, { type: "uint256" }],
  PLACE_SELL: [{ type: "bool" }, { type: "uint256" }, { type: "uint256" }],
  FILL_SELL: [{ type: "uint256" }, { type: "uint256" }],
  FILL_BUY: [{ type: "uint256" }, { type: "uint256" }],
  CANCEL_ORDER: [{ type: "uint256" }],
  PARLAY: [{ type: "uint256[]" }, { type: "bool[]" }, { type: "uint256" }],
};

/** Pure: an action's arguments as the contract reads them from `data`. */
export function encodeActionData(action: AgentAction, values: readonly unknown[]): Hex {
  return encodeAbiParameters(DATA_TYPES[action] as never, values as never);
}

/** Pure: the arguments back out of `data`, so the rules check reads what the contract will run, not a description. */
export function decodeActionData(action: AgentAction, data: Hex): readonly unknown[] {
  return decodeAbiParameters(DATA_TYPES[action] as never, data) as readonly unknown[];
}

export function agentDomain(chainId: number, gateway: Address) {
  return { name: "Asset Oracle Agent Allowance", version: "1", chainId, verifyingContract: gateway } as const;
}

/** Pure: the typed data an agent signs, with numbers as strings so it travels as JSON. */
export function typedDataForAgent(chainId: number, gateway: Address, intent: Intent) {
  return {
    domain: agentDomain(chainId, gateway),
    types: INTENT_TYPES,
    primaryType: "Intent" as const,
    message: serializeIntent(intent),
  };
}

export function serializeIntent(intent: Intent) {
  return {
    user: intent.user, agent: intent.agent, action: intent.action, marketId: intent.marketId.toString(), data: intent.data,
    maxSpend: intent.maxSpend.toString(), nonce: intent.nonce.toString(), deadline: intent.deadline.toString(),
    epoch: intent.epoch.toString(), grantId: intent.grantId.toString(),
  };
}

/** Pure: an intent sent back by an agent, checked field by field. Throws with a plain reason. */
export function parseIntent(raw: unknown): Intent {
  if (!raw || typeof raw !== "object") throw new Error("The intent must be the object prepare_agent_action returned.");
  const value = raw as Record<string, unknown>;
  const num = (key: string) => {
    const text = String(value[key] ?? "");
    if (!/^\d{1,78}$/.test(text)) throw new Error(`The intent's ${key} must be a whole number.`);
    return BigInt(text);
  };
  const addr = (key: string) => {
    const text = String(value[key] ?? "");
    if (!isAddress(text)) throw new Error(`The intent's ${key} must be an address.`);
    return getAddress(text);
  };
  const action = Number(value.action);
  if (!Number.isInteger(action) || action < 0 || action >= AGENT_ACTIONS.length) throw new Error("The intent's action is not one this contract knows.");
  const data = String(value.data ?? "");
  if (!/^0x([0-9a-fA-F]{2}){0,4096}$/.test(data)) throw new Error("The intent's data must be hex.");
  return {
    user: addr("user"), agent: addr("agent"), action, marketId: num("marketId"), data: data as Hex,
    maxSpend: num("maxSpend"), nonce: num("nonce"), deadline: num("deadline"), epoch: num("epoch"), grantId: num("grantId"),
  };
}

/** A random 64-bit nonce: unordered, so several intents can be in flight at once. */
export function randomNonce(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return bytes.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
}

export type AgentSetup = { chain: EvmChainConfig; gateway: Address; rulesKey?: Hex; relayerKey?: Hex };

/** The agent-allowance contract and keys on a chain, or a plain reason it isn't switched on there. */
export function agentSetup(chainId: number, env: NodeJS.ProcessEnv = process.env): AgentSetup | { off: string } {
  const chain = getEvmChain(chainId);
  if (!chain) return { off: `Chain ${chainId} isn't available here.` };
  const gateway = (chain.contracts as Record<string, string | undefined>).agentAllowance;
  if (!gateway || !isAddress(gateway)) return { off: `Agent allowances aren't switched on for ${chain.name} yet.` };
  const key = (name: string) => {
    const value = env[`${name}_${chainId}`]?.trim();
    return value && /^0x[0-9a-fA-F]{64}$/.test(value) ? (value as Hex) : undefined;
  };
  return { chain, gateway: getAddress(gateway), rulesKey: key("AGENT_RULES_SIGNER_PRIVATE_KEY"), relayerKey: key("AGENT_RELAYER_PRIVATE_KEY") };
}

export async function readAllowance(chainId: number, gateway: Address, user: Address, agent: Address) {
  const [limits, usable, grantId, spentToday, actionsToday, epoch] = await createEvmPublicClient(chainId).readContract({
    address: gateway, abi: AGENT_ALLOWANCE_ABI, functionName: "allowanceOf", args: [user, agent],
  });
  return { limits, usable, grantId, spentToday, actionsToday, epoch };
}

/** True when `signature` is the agent's signature over the intent on this chain and contract. */
export async function agentSigned(chainId: number, gateway: Address, intent: Intent, signature: Hex): Promise<boolean> {
  try {
    const signer = await recoverTypedDataAddress({
      domain: agentDomain(chainId, gateway), types: INTENT_TYPES, primaryType: "Intent", message: intent, signature,
    });
    return getAddress(signer) === getAddress(intent.agent);
  } catch {
    return false;
  }
}

/** The rules service's countersignature. Only called after every check has passed. */
export async function countersign(setup: AgentSetup, intent: Intent): Promise<Hex> {
  if (!setup.rulesKey) throw new Error("The rules service key isn't set for this chain.");
  return privateKeyToAccount(setup.rulesKey).signTypedData({
    domain: agentDomain(setup.chain.chainId, setup.gateway), types: INTENT_TYPES, primaryType: "Intent", message: intent,
  });
}

/** Sends an intent with both signatures from the relayer, after a dry run, and waits for it. */
export async function relay(setup: AgentSetup, intent: Intent, agentSignature: Hex, rulesSignature: Hex) {
  if (!setup.relayerKey) throw new Error("The relayer key isn't set for this chain.");
  const { chain } = setup;
  const viemChain = defineChain({
    id: chain.chainId, name: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: { default: { http: [...chain.rpcUrls] } },
  });
  const account = privateKeyToAccount(setup.relayerKey);
  const publicClient = createEvmPublicClient(chain.chainId);
  const walletClient = createWalletClient({ account, chain: viemChain, transport: fallback(chain.rpcUrls.map((url) => http(url))) });
  const { request } = await publicClient.simulateContract({
    account, address: setup.gateway, abi: AGENT_ALLOWANCE_ABI, functionName: "execute", args: [intent, agentSignature, rulesSignature],
  });
  const hash = await walletClient.writeContract({ ...request, chain: viemChain, account });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 90_000 });
  return { hash, status: receipt.status, blockNumber: receipt.blockNumber };
}

const BPS = 10_000n;
/** The rules service refuses a sale below this share of a unit's fair price. */
export const SELL_FLOOR_SHARE_BPS = 8_000n;
/** The rules service refuses a purchase above a unit's fair price plus this margin (and never at 1 or more). */
export const BUY_MARGIN_BPS = 200n;

/**
 * Pure: what one unit of a side is worth at the crowd's own odds, in token units. A unit pays
 * (total - settlement fee) / sidePool when the side wins, and the crowd puts that at sidePool / total, so the unit is
 * worth (total - fee) / total, where the fee is the settlement share of the other side. Close to 1 at any odds.
 */
export function fairUnitPrice(sidePool: bigint, otherPool: bigint, settlementFeeBps: bigint, unit: bigint): bigint {
  const total = sidePool + otherPool;
  if (total === 0n) return (unit * (BPS - settlementFeeBps)) / BPS;
  const fee = (otherPool * settlementFeeBps) / BPS;
  return ((total - fee) * unit) / total;
}

/** Pure: the lowest price the rules service countersigns for selling a unit (a share of the fair price, rounded up). */
export function lowestSellPrice(fair: bigint): bigint {
  return (fair * SELL_FLOOR_SHARE_BPS + BPS - 1n) / BPS;
}

/** Pure: the highest price the rules service countersigns for buying a unit (fair plus a margin, below 1). */
export function highestBuyPrice(fair: bigint, unit: bigint): bigint {
  const cap = (fair * (BPS + BUY_MARGIN_BPS)) / BPS;
  return cap < unit ? cap : unit - 1n;
}

/** Pure: a price limit from the person's allowance (basis points of one token per unit) in token units. */
export function priceFromBps(bps: number | bigint, unit: bigint): bigint {
  return (BigInt(bps) * unit) / BPS;
}

/**
 * How many actions the rules service sends for one agent key, and for one person, before it waits. Asset Oracle's
 * relayer pays the gas for each, so this keeps one allowance from running up its costs (in addition to the
 * person's own daily action limit on-chain).
 */
export const AGENT_RATE_LIMITS = {
  perAgentPerMinute: 20,
  perPersonPerHour: 120,
} as const;

type Hit = { count: number; resetAt: number };

/** Pure state: fixed-window counters by key. `take` returns false once a key is over its limit for the window. */
export class WindowCounter {
  private readonly hits = new Map<string, Hit>();
  constructor(private readonly windowMs: number, private readonly max: number) {}
  take(key: string, now: number): boolean {
    let hit = this.hits.get(key);
    if (!hit || hit.resetAt <= now) {
      hit = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, hit);
    }
    hit.count += 1;
    if (this.hits.size > 20_000) {
      for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    }
    return hit.count <= this.max;
  }
}

const perAgent = new WindowCounter(60_000, AGENT_RATE_LIMITS.perAgentPerMinute);
const perPerson = new WindowCounter(60 * 60_000, AGENT_RATE_LIMITS.perPersonPerHour);

/** Counts one submitted action; returns a plain reason when the agent key or the person is over the limit. */
export function takeAgentRateLimit(chainId: number, user: Address, agent: Address, now: number): string | null {
  const agentOk = perAgent.take(`${chainId}:${agent.toLowerCase()}`, now);
  const personOk = perPerson.take(`${chainId}:${user.toLowerCase()}`, now);
  if (!agentOk) return `This agent key has sent ${AGENT_RATE_LIMITS.perAgentPerMinute} actions in the last minute. Wait a minute and try again.`;
  if (!personOk) return `This wallet's agents have sent ${AGENT_RATE_LIMITS.perPersonPerHour} actions in the last hour. Wait and try again later.`;
  return null;
}

/**
 * Pure: the personal alerts an action should send the person, each with a key so it goes at most once: the first time
 * an agent fills someone else's order, and the first time in a UTC day an agent spends more than half its budget.
 */
export function agentAlertsFor(input: {
  chainId: number; user: Address; agent: Address; action: AgentAction; spentToday: bigint; dailyBudget: bigint; nowMs: number;
  summary: string; chainName: string;
}): { key: string; text: string }[] {
  const ending = input.agent.slice(-6);
  const user = input.user.toLowerCase();
  const agent = input.agent.toLowerCase();
  const alerts: { key: string; text: string }[] = [];
  if (input.action === "FILL_SELL" || input.action === "FILL_BUY") {
    alerts.push({
      key: `agent-first-fill:${input.chainId}:${user}:${agent}`,
      text: `Your agent key ending ${ending} filled someone else's order for the first time on ${input.chainName}: ${input.summary}. ` +
        "If you didn't expect this, end the allowance from Agents, Allowance on Asset Oracle.",
    });
  }
  if (input.dailyBudget > 0n && input.spentToday * 2n > input.dailyBudget) {
    const day = Math.floor(input.nowMs / 86_400_000);
    alerts.push({
      key: `agent-half-budget:${input.chainId}:${user}:${agent}:${day}`,
      text: `Your agent key ending ${ending} has spent more than half of today's budget on ${input.chainName}. ` +
        "If you didn't expect this, end the allowance from Agents, Allowance on Asset Oracle.",
    });
  }
  return alerts;
}
