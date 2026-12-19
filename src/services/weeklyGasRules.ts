import { getAddress, isAddress, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/**
 * Scheduled gas: one top-up wallet sends gas to every operating wallet (the bot, the Quick Rounds operator and the
 * Verify validators) on every chain this service runs.
 * - Asset Chain testnet: a flat amount to every wallet every Saturday from 00:00 Lagos time (owner, 11 Dec 2026).
 * - Mainnet (Asset Chain, BNB Chain, Base): an amount per role on the 3rd of every month from 00:00 Lagos time
 *   (owner, 19 Dec 2026).
 * The owner wallet gets nothing on any chain (owner, 19 Dec 2026). It replaces the validators' daily share and the
 * automatic refills; low-gas warnings stay. Pure rules only (no database, no network), so they can be tested. The
 * sending is in weeklyGas.ts.
 */

/** The top-up wallet the owner named. GAS_TOPUP_PRIVATE_KEY must be this wallet's key, or nothing is sent. */
export const GAS_TOPUP_WALLET = "0xb94185491c78e7331c5d53e9b0df74970b3c9b8a";

/** Weekly chains: per wallet, per week, in the chain's own gas token. */
export const WEEKLY_GAS_DEFAULTS: Readonly<Record<number, string>> = {
  42421: "0.1", // Asset Chain testnet (Enugu), RWA
};

/** The owner wallet. It never gets scheduled gas, even when it is also listed as a validator (owner, 19 Dec 2026). */
export const OWNER_WALLET = "0x348F4b8CDd0a1167389315bB36bC338310C521c6"; // same as MAINNET_OWNER in contracts/scripts/mainnet-config.ts

export type GasRole = "bot" | "quick-rounds" | "validator";

/**
 * Monthly chains: per wallet of each role, per month, in the chain's own gas token (owner, 19 Dec 2026).
 * A role a chain does not list gets nothing there.
 */
export const MONTHLY_GAS_DEFAULTS: Readonly<Record<number, Readonly<Partial<Record<GasRole, string>>>>> = {
  42420: { bot: "5", "quick-rounds": "3", validator: "0.05" }, // Asset Chain mainnet, RWA
  56: { bot: "0.02", validator: "0.001" }, // BNB Chain, BNB
  8453: { bot: "0.002", validator: "0.0001" }, // Base, ETH
};

/** The day of the month (Lagos) when monthly gas goes out. */
export const MONTHLY_GAS_DAY = 3;

/** How often a chain is funded: monthly for the chains in MONTHLY_GAS_DEFAULTS, weekly for every other chain. */
export function gasSchedule(chainId: number): "weekly" | "monthly" {
  return MONTHLY_GAS_DEFAULTS[chainId] ? "monthly" : "weekly";
}

/** A setting can raise a chain's weekly amount to at most this many times its default; anything above sends nothing. */
const MAX_TIMES_DEFAULT = 100n;
/** For a chain with no default, the most a setting can ask for, per wallet per week. */
const MAX_WITHOUT_DEFAULT = "0.01";

/** A setting can raise a monthly amount to at most this many times its default; anything above sends nothing. */
const MAX_MONTHLY_TIMES_DEFAULT = 10n;

/** On unless GAS_WEEKLY_ENABLED=false (the setting switches the monthly sends off too). */
export function weeklyGasOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GAS_WEEKLY_ENABLED?.trim().toLowerCase() !== "false";
}

/** The address GAS_TOPUP_PRIVATE_KEY has to belong to (GAS_TOPUP_WALLET_ADDRESS, else the owner's top-up wallet). */
export function expectedTopUpWallet(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.GAS_TOPUP_WALLET_ADDRESS?.trim();
  return (raw && isAddress(raw) ? raw : GAS_TOPUP_WALLET).toLowerCase();
}

function settingEntry(raw: string | undefined, chainId: number): unknown {
  const text = raw?.trim();
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return (parsed as Record<string, unknown>)[String(chainId)];
  } catch {
    return undefined; // an unreadable setting keeps the defaults
  }
}

function overrideFor(chainId: number, env: NodeJS.ProcessEnv): string | undefined {
  const value = settingEntry(env.GAS_WEEKLY_AMOUNTS_JSON, chainId);
  return value === undefined || value === null || typeof value === "object" ? undefined : String(value);
}

/** Pure: a decimal amount in the token's smallest unit, or 0 when it is not a plain positive number. */
function toUnits(raw: string | undefined, decimals: number): bigint {
  const value = raw?.trim();
  if (!value || !/^\d+(\.\d+)?$/.test(value)) return 0n;
  try {
    const amount = parseUnits(value, decimals);
    return amount > 0n ? amount : 0n;
  } catch {
    return 0n;
  }
}

/**
 * Pure: what each wallet gets on this chain each week, in the gas token's smallest unit. 0 means nothing is sent there.
 * GAS_WEEKLY_AMOUNTS_JSON (for example {"56": "0.0002"}) changes a chain's amount; "0" turns that chain off.
 */
export function weeklyAmount(chainId: number, decimals: number, env: NodeJS.ProcessEnv = process.env): bigint {
  if (gasSchedule(chainId) === "monthly") return 0n; // monthly chains never get weekly gas
  const fallback = WEEKLY_GAS_DEFAULTS[chainId];
  const raw = (overrideFor(chainId, env) ?? fallback)?.trim();
  if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return 0n;
  let amount: bigint;
  try { amount = parseUnits(raw, decimals); } catch { return 0n; }
  if (amount <= 0n) return 0n;
  const ceiling = fallback ? parseUnits(fallback, decimals) * MAX_TIMES_DEFAULT : parseUnits(MAX_WITHOUT_DEFAULT, decimals);
  return amount > ceiling ? 0n : amount;
}

/**
 * Pure: what one wallet of this role gets on a monthly chain each month, in the gas token's smallest unit. 0 means
 * nothing is sent. GAS_MONTHLY_AMOUNTS_JSON (for example {"56": {"bot": "0.03"}}) changes a role's amount, at most 10
 * times its default; "0" turns it off. A role with no default on that chain always gets nothing.
 */
export function monthlyAmount(chainId: number, role: GasRole, decimals: number, env: NodeJS.ProcessEnv = process.env): bigint {
  const fallback = MONTHLY_GAS_DEFAULTS[chainId]?.[role];
  if (!fallback) return 0n;
  const entry = settingEntry(env.GAS_MONTHLY_AMOUNTS_JSON, chainId);
  const override = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>)[role] : undefined;
  const amount = toUnits(override === undefined || override === null ? fallback : String(override), decimals);
  const ceiling = toUnits(fallback, decimals) * MAX_MONTHLY_TIMES_DEFAULT;
  return amount > ceiling ? 0n : amount;
}

/** Pure: what one wallet of this role gets per send on this chain, weekly or monthly. */
export function scheduledAmount(chainId: number, role: GasRole, decimals: number, env: NodeJS.ProcessEnv = process.env): bigint {
  return gasSchedule(chainId) === "monthly" ? monthlyAmount(chainId, role, decimals, env) : weeklyAmount(chainId, decimals, env);
}

/** Pure: the Lagos month (YYYY-MM) when it is the 3rd of the month in Lagos (UTC+1, no daylight saving), otherwise null. */
export function lagosMonthlyGasDay(now: number): string | null {
  const lagos = new Date(now + 3_600_000);
  return lagos.getUTCDate() === MONTHLY_GAS_DAY ? lagos.toISOString().slice(0, 7) : null;
}

/** Pure: the period a chain is due for right now (a Saturday's date or a month), or null when nothing is due today. */
export function gasPeriod(chainId: number, now: number): string | null {
  return gasSchedule(chainId) === "monthly" ? lagosMonthlyGasDay(now) : lagosSaturday(now);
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

export type GasRecipient = { role: GasRole; label: string; address: `0x${string}` };

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Pure: every wallet that gets scheduled gas on one chain, each once: the bot, the Quick Rounds operator (Asset Chain
 * only, where Quick Rounds runs), then the validators (VERIFY_VALIDATOR_ADDRESSES and the seats read from that chain's
 * Verify). The top-up wallet itself is never on the list, and neither is the owner wallet (owner, 19 Dec 2026).
 */
export function weeklyRecipients(input: {
  chainId: number; isDefault: boolean; onchainValidators: readonly string[]; topUpWallet?: string | null; env?: NodeJS.ProcessEnv;
}): GasRecipient[] {
  const env = input.env ?? process.env;
  const out: GasRecipient[] = [];
  const seen = new Set<string>([ZERO, OWNER_WALLET.toLowerCase()]);
  if (input.topUpWallet) seen.add(input.topUpWallet.toLowerCase());
  const add = (role: GasRecipient["role"], label: string, raw: string | null | undefined) => {
    const value = raw?.trim();
    if (!value || !isAddress(value) || seen.has(value.toLowerCase())) return false;
    seen.add(value.toLowerCase());
    out.push({ role, label, address: getAddress(value) });
    return true;
  };
  add("bot", "Bot", chainBotWallet(input.chainId, env));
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
