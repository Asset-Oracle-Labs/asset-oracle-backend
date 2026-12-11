import { getAddress, isAddress, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/**
 * Weekly gas: one top-up wallet sends a fixed amount of gas to every operating wallet (the bot, the owner wallet,
 * the Quick Rounds operator and the Verify validators) on every chain, every Saturday at 00:00 Lagos time. Decided by the owner on
 * 11 Dec 2026. It replaces the validators' daily share and the automatic refills; low-gas warnings stay.
 * Pure rules only (no database, no network), so they can be tested. The sending is in weeklyGas.ts.
 */

/** The top-up wallet the owner named. GAS_TOPUP_PRIVATE_KEY must be this wallet's key, or nothing is sent. */
export const GAS_TOPUP_WALLET = "0xb94185491c78e7331c5d53e9b0df74970b3c9b8a";

/** The owner wallet the owner asked to receive weekly gas too (11 Dec 2026). GAS_OWNER_WALLET_ADDRESS replaces it. */
export const GAS_OWNER_WALLET = "0x348F4b8CDd0a1167389315bB36bC338310C521c6";

/** The owner wallet that gets weekly gas: GAS_OWNER_WALLET_ADDRESS if it is an address, else the owner's wallet. */
export function gasOwnerWallet(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.GAS_OWNER_WALLET_ADDRESS?.trim();
  return raw && isAddress(raw) ? raw : GAS_OWNER_WALLET;
}

/** Per wallet, per week, in the chain's own gas token. */
export const WEEKLY_GAS_DEFAULTS: Readonly<Record<number, string>> = {
  42421: "0.1", // Asset Chain testnet (Enugu), RWA
  42420: "0.01", // Asset Chain mainnet, RWA
  56: "0.0001", // BNB Chain, BNB
  8453: "0.00001", // Base, ETH
};

/** A setting can raise a chain's weekly amount to at most this many times its default; anything above sends nothing. */
const MAX_TIMES_DEFAULT = 100n;
/** For a chain with no default, the most a setting can ask for, per wallet per week. */
const MAX_WITHOUT_DEFAULT = "0.01";

/** On unless GAS_WEEKLY_ENABLED=false. */
export function weeklyGasOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GAS_WEEKLY_ENABLED?.trim().toLowerCase() !== "false";
}

/** The address GAS_TOPUP_PRIVATE_KEY has to belong to (GAS_TOPUP_WALLET_ADDRESS, else the owner's top-up wallet). */
export function expectedTopUpWallet(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.GAS_TOPUP_WALLET_ADDRESS?.trim();
  return (raw && isAddress(raw) ? raw : GAS_TOPUP_WALLET).toLowerCase();
}

function overrideFor(chainId: number, env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.GAS_WEEKLY_AMOUNTS_JSON?.trim();
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const value = (parsed as Record<string, unknown>)[String(chainId)];
    return value === undefined || value === null ? undefined : String(value);
  } catch {
    return undefined; // an unreadable setting keeps the defaults
  }
}

/**
 * Pure: what each wallet gets on this chain each week, in the gas token's smallest unit. 0 means nothing is sent there.
 * GAS_WEEKLY_AMOUNTS_JSON (for example {"56": "0.0002"}) changes a chain's amount; "0" turns that chain off.
 */
export function weeklyAmount(chainId: number, decimals: number, env: NodeJS.ProcessEnv = process.env): bigint {
  const fallback = WEEKLY_GAS_DEFAULTS[chainId];
  const raw = (overrideFor(chainId, env) ?? fallback)?.trim();
  if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return 0n;
  let amount: bigint;
  try { amount = parseUnits(raw, decimals); } catch { return 0n; }
  if (amount <= 0n) return 0n;
  const ceiling = fallback ? parseUnits(fallback, decimals) * MAX_TIMES_DEFAULT : parseUnits(MAX_WITHOUT_DEFAULT, decimals);
  return amount > ceiling ? 0n : amount;
}

/** Pure: the Lagos date (YYYY-MM-DD) when it is Saturday in Lagos (UTC+1, no daylight saving), otherwise null. */
export function lagosSaturday(now: number): string | null {
  const lagos = new Date(now + 3_600_000);
  return lagos.getUTCDay() === 6 ? lagos.toISOString().slice(0, 10) : null;
}

/** The bot wallet on one chain: its entry in EVM_CHAIN_AUTOMATION_KEYS_JSON, else the service's AUTOMATION_WALLET_ADDRESS. */
export function chainBotWallet(chainId: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.EVM_CHAIN_AUTOMATION_KEYS_JSON?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, { walletAddress?: unknown } | undefined>;
      const own = parsed?.[String(chainId)]?.walletAddress;
      if (typeof own === "string" && isAddress(own.trim())) return own.trim();
    } catch { /* fall back to the service's own wallet */ }
  }
  const service = env.AUTOMATION_WALLET_ADDRESS?.trim();
  return service && isAddress(service) ? service : null;
}

function quickRoundsOperator(env: NodeJS.ProcessEnv): string | null {
  const address = env.QUICK_ROUNDS_OPERATOR_ADDRESS?.trim();
  if (address && isAddress(address)) return address;
  const key = env.QUICK_ROUNDS_OPERATOR_PRIVATE_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
  try { return privateKeyToAccount(key as `0x${string}`).address; } catch { return null; }
}

export type GasRecipient = { role: "bot" | "owner" | "quick-rounds" | "validator"; label: string; address: `0x${string}` };

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Pure: every wallet that gets weekly gas on one chain, each once: the bot, the owner wallet, the Quick Rounds operator (Asset Chain only,
 * where Quick Rounds runs), then the validators (VERIFY_VALIDATOR_ADDRESSES and the seats read from that chain's Verify).
 * The top-up wallet itself is never on the list.
 */
export function weeklyRecipients(input: {
  chainId: number; isDefault: boolean; onchainValidators: readonly string[]; topUpWallet?: string | null; env?: NodeJS.ProcessEnv;
}): GasRecipient[] {
  const env = input.env ?? process.env;
  const out: GasRecipient[] = [];
  const seen = new Set<string>([ZERO]);
  if (input.topUpWallet) seen.add(input.topUpWallet.toLowerCase());
  const add = (role: GasRecipient["role"], label: string, raw: string | null | undefined) => {
    const value = raw?.trim();
    if (!value || !isAddress(value) || seen.has(value.toLowerCase())) return false;
    seen.add(value.toLowerCase());
    out.push({ role, label, address: getAddress(value) });
    return true;
  };
  add("bot", "Bot", chainBotWallet(input.chainId, env));
  add("owner", "Owner", gasOwnerWallet(env));
  if (input.isDefault) add("quick-rounds", "Quick Rounds operator", quickRoundsOperator(env));
  let validator = 0;
  const validators = [
    ...(env.VERIFY_VALIDATOR_ADDRESSES ?? "").split(",").map((value) => value.trim()).filter(Boolean),
    ...input.onchainValidators,
  ];
  for (const address of validators) {
    if (add("validator", `Validator ${validator + 1}`, address)) validator += 1;
  }
  return out;
}
