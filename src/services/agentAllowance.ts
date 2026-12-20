import {
  createWalletClient, decodeAbiParameters, defineChain, encodeAbiParameters, fallback, getAddress, http, isAddress, recoverTypedDataAddress,
  type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createEvmPublicClient, getEvmChain, type EvmChainConfig } from "../config/chainRegistry.js";

/**
 * Agent allowances (next contract version, not deployed): a person grants their own AI agent's key an allowance on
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
    ] },
    { name: "usable", type: "bool" }, { name: "grantId", type: "uint64" }, { name: "spentToday", type: "uint256" }, { name: "actionsToday", type: "uint256" },
  ] },
  { type: "function", name: "ceiling", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "rulesSigner", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "nonceUsed", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "nonce", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [
    { name: "intent", type: "tuple", components: [
      { name: "user", type: "address" }, { name: "agent", type: "address" }, { name: "action", type: "uint8" }, { name: "marketId", type: "uint256" },
      { name: "data", type: "bytes" }, { name: "maxSpend", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint64" },
    ] },
    { name: "agentSignature", type: "bytes" }, { name: "rulesSignature", type: "bytes" },
  ], outputs: [] },
] as const;

export const INTENT_TYPES = {
  Intent: [
    { name: "user", type: "address" }, { name: "agent", type: "address" }, { name: "action", type: "uint8" },
    { name: "marketId", type: "uint256" }, { name: "data", type: "bytes" }, { name: "maxSpend", type: "uint256" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint64" },
  ],
} as const;

export type Intent = {
  user: Address; agent: Address; action: number; marketId: bigint; data: Hex; maxSpend: bigint; nonce: bigint; deadline: bigint;
};

/** How long a prepared intent stays valid: long enough for an agent to sign it, short enough not to linger. */
export const INTENT_LIFETIME_SECONDS = 10 * 60;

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
    maxSpend: num("maxSpend"), nonce: num("nonce"), deadline: num("deadline"),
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
  const [limits, usable, grantId, spentToday, actionsToday] = await createEvmPublicClient(chainId).readContract({
    address: gateway, abi: AGENT_ALLOWANCE_ABI, functionName: "allowanceOf", args: [user, agent],
  });
  return { limits, usable, grantId, spentToday, actionsToday };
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

/** Pure: the lowest price the rules service accepts for selling a side, from the crowd's odds on it. */
export const SELL_PRICE_BAND = 0.2;
export function lowestFairSellPrice(sidePool: bigint, otherPool: bigint): number {
  const total = sidePool + otherPool;
  if (total === 0n) return 0.01;
  const odds = Number(sidePool * 1_000_000n / total) / 1_000_000;
  return Math.max(0.01, Math.round((odds - SELL_PRICE_BAND) * 100) / 100);
}
