import { createPublicClient, formatEther, getAddress, http, isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { notifyOnce } from "./telegramNotifier.js";
import { adminCard } from "./adminMessages.js";

/**
 * The gas of every operating wallet (bot, Quick Rounds operator, validators) and how many days it lasts, for the
 * owner's dashboard. Gas is sent only on the owner's schedule from the top-up wallet (weeklyGas.ts); nothing here
 * sends anything. The Treasury (the owner's MPCVault) never signs anything.
 */
export type WalletRole = "bot" | "quick-rounds" | "validator";
export type OperatingWallet = { role: WalletRole; label: string; address: Address };

const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;

/** The wallets that pay gas to run Asset Oracle, from public settings (a private key is used only to read its address). */
export function operatingWallets(env: NodeJS.ProcessEnv = process.env): OperatingWallet[] {
  const out: OperatingWallet[] = [];
  const seen = new Set<string>();
  const add = (role: WalletRole, label: string, raw: string | undefined) => {
    const value = raw?.trim();
    if (!value || !isAddress(value)) return;
    const address = getAddress(value);
    if (seen.has(address.toLowerCase())) return;
    seen.add(address.toLowerCase());
    out.push({ role, label, address });
  };
  add("bot", "Bot", env.AUTOMATION_WALLET_ADDRESS);
  const operatorKey = env.QUICK_ROUNDS_OPERATOR_PRIVATE_KEY?.trim();
  if (operatorKey && HEX_KEY.test(operatorKey)) {
    try { add("quick-rounds", "Quick Rounds operator", privateKeyToAccount(operatorKey as Hex).address); } catch { /* not a key */ }
  }
  (env.VERIFY_VALIDATOR_ADDRESSES ?? "").split(",").map((value) => value.trim()).filter(Boolean)
    .forEach((address, index) => add("validator", `Validator ${index + 1}`, address));
  return out;
}

const VALIDATOR_SEAT_ABI = [
  { type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "validators", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
] as const;
const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Pure: the operating wallets plus validators read on-chain. Each validator is added once (an address already listed,
 * for example from VERIFY_VALIDATOR_ADDRESSES, keeps its place) and numbered after the ones already listed.
 */
export function mergeValidators(wallets: OperatingWallet[], onchain: readonly string[]): OperatingWallet[] {
  const out = [...wallets];
  const seen = new Set(out.map((wallet) => wallet.address.toLowerCase()));
  let number = out.filter((wallet) => wallet.role === "validator").length;
  for (const raw of onchain) {
    if (!isAddress(raw) || raw.toLowerCase() === ZERO || seen.has(raw.toLowerCase())) continue;
    seen.add(raw.toLowerCase());
    number += 1;
    out.push({ role: "validator", label: `Validator ${number}`, address: getAddress(raw) });
  }
  return out;
}

/**
 * The five validators seated on Asset Oracle Verify (Version 5), read from the chain, so the gas check covers them even
 * when VERIFY_VALIDATOR_ADDRESSES is not set. Empty on older contracts or when the read fails.
 */
export async function onchainValidators(): Promise<string[]> {
  const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim();
  if (!manager || !isAddress(manager)) return [];
  try {
    const client = publicClient();
    const verify = await client.readContract({ address: manager, abi: VALIDATOR_SEAT_ABI, functionName: "verify" });
    if (!verify || verify.toLowerCase() === ZERO) return [];
    const seats = await Promise.all([0n, 1n, 2n, 3n, 4n].map((seat) =>
      client.readContract({ address: verify, abi: VALIDATOR_SEAT_ABI, functionName: "validators", args: [seat] }).catch(() => ZERO)));
    return seats.filter((address) => address.toLowerCase() !== ZERO);
  } catch {
    return [];
  }
}

/** Every wallet the gas check covers: the configured ones plus the validators seated on-chain. */
export async function walletsToWatch(): Promise<OperatingWallet[]> {
  return mergeValidators(operatingWallets(), await onchainValidators());
}

export type Snapshot = { day: string; balanceWei: bigint };

/**
 * Pure: average RWA used per day from daily balance snapshots (oldest first). Only days where the balance fell count;
 * a day it rose (a top-up) says nothing about use and is skipped. Null until there is at least one such day.
 */
export function dailyUse(snapshots: readonly Snapshot[], lookbackDays = 7): bigint | null {
  const recent = snapshots.slice(-(lookbackDays + 1));
  let used = 0n;
  let days = 0;
  for (let i = 1; i < recent.length; i += 1) {
    const drop = recent[i - 1].balanceWei - recent[i].balanceWei;
    if (drop < 0n) continue;
    used += drop;
    days += 1;
  }
  return days === 0 ? null : used / BigInt(days);
}

/** Pure: how many days a balance lasts at a daily use (one decimal), or null when use is unknown or zero. */
export function daysLeft(balanceWei: bigint, perDayWei: bigint | null): number | null {
  if (perDayWei === null || perDayWei <= 0n) return null;
  return Number((balanceWei * 10n) / perDayWei) / 10;
}

/**
 * Low gas (owner, 29 Dec 2026): the testnet bot ran dry and markets stopped closing with no warning, because testnet
 * gets no scheduled gas. The hourly check now tells the owner on Telegram when an operating wallet is running low.
 * "low" is under LOW_GAS_DAYS days left, or under LOW_GAS_FLOOR when its daily use isn't known yet; "empty" is under
 * EMPTY_GAS_DAYS days left (or a tenth of the floor). Daily use is the higher of the 7-day average and the last day's
 * use, so a sudden jump (new work for the bot) is caught before the average catches up.
 */
export const LOW_GAS_DAYS = 2;
export const EMPTY_GAS_DAYS = 0.5;
export const LOW_GAS_FLOOR_WEI = 50_000_000_000_000_000n; // 0.05 of the gas token

export function recentDailyUse(snapshots: readonly Snapshot[]): bigint | null {
  const average = dailyUse(snapshots);
  const last = snapshots.length >= 2 ? snapshots[snapshots.length - 2].balanceWei - snapshots[snapshots.length - 1].balanceWei : null;
  const lastFullDay = snapshots.length >= 3 ? snapshots[snapshots.length - 3].balanceWei - snapshots[snapshots.length - 2].balanceWei : null;
  const candidates = [average, last, lastFullDay].filter((value): value is bigint => value !== null && value > 0n);
  return candidates.length ? candidates.reduce((a, b) => (b > a ? b : a)) : null;
}

/** Pure: whether a wallet's gas is fine, low or nearly empty. */
export function gasLevel(balanceWei: bigint, perDayWei: bigint | null): { level: "ok" | "low" | "empty"; daysLeft: number | null } {
  const left = daysLeft(balanceWei, perDayWei);
  if (left === null) {
    if (balanceWei < LOW_GAS_FLOOR_WEI / 10n) return { level: "empty", daysLeft: null };
    return { level: balanceWei < LOW_GAS_FLOOR_WEI ? "low" : "ok", daysLeft: null };
  }
  return { level: left < EMPTY_GAS_DAYS ? "empty" : left < LOW_GAS_DAYS ? "low" : "ok", daysLeft: left };
}

/** What the wallet's work stops when it runs dry, for the alert. */
const STOPS: Record<WalletRole, string> = {
  bot: "Markets and match cards stop opening, closing and paying out.",
  "quick-rounds": "Quick Rounds stop recording prices.",
  validator: "This validator can't vote.",
};

async function alertLowGas(wallets: readonly OperatingWallet[], balances: readonly (bigint | null)[]): Promise<number> {
  const history = await snapshotsFor(wallets.map((wallet) => wallet.address)).catch(() => new Map<string, Snapshot[]>());
  const day = new Date().toISOString().slice(0, 10);
  let sent = 0;
  for (const [index, wallet] of wallets.entries()) {
    const balance = balances[index];
    if (balance === null || balance === undefined) continue;
    const perDay = recentDailyUse(history.get(wallet.address.toLowerCase()) ?? []);
    const { level, daysLeft: left } = gasLevel(balance, perDay);
    if (level === "ok") continue;
    const symbol = NETWORK.nativeSymbol;
    const ok = await notifyOnce(`gas-${level}:${NETWORK.name}:${wallet.address.toLowerCase()}:${day}`, adminCard({
      icon: level === "empty" ? "🛑" : "⛽",
      title: `${wallet.label} gas ${level === "empty" ? "nearly empty" : "running low"} on ${NETWORK.chainName}`,
      lines: [STOPS[wallet.role]],
      facts: [
        ["Wallet", wallet.address],
        ["Balance", `${Number(formatEther(balance)).toFixed(4)} ${symbol}`],
        ["Uses per day", perDay === null ? "not known yet" : `${Number(formatEther(perDay)).toFixed(4)} ${symbol}`],
        ["Lasts", left === null ? "unknown" : left < 1 ? `about ${Math.max(1, Math.round(left * 24))} hours` : `about ${left} days`],
      ],
      action: `Send ${symbol} to this wallet on ${NETWORK.chainName}.`,
    }), "admin").catch(() => false);
    if (ok) sent += 1;
  }
  return sent;
}

let tablesReady: Promise<void> | null = null;
export function ensureTables(): Promise<void> {
  tablesReady ??= (async () => {
    await database.query(`
      CREATE TABLE IF NOT EXISTS wallet_gas_snapshots (
        network TEXT NOT NULL,
        address TEXT NOT NULL,
        day DATE NOT NULL,
        balance_wei NUMERIC(78, 0) NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (network, address, day)
      )`);
    await database.query(`
      CREATE TABLE IF NOT EXISTS gas_topups (
        id BIGSERIAL PRIMARY KEY,
        network TEXT NOT NULL,
        address TEXT NOT NULL,
        amount_wei NUMERIC(78, 0) NOT NULL,
        tx_hash TEXT NOT NULL,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    // "monthly" = the monthly gas from the top-up wallet (weeklyGas.ts). Older rows hold "topup", "validator-daily"
    // and "weekly" from earlier rules, which are gone.
    await database.query("ALTER TABLE gas_topups ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'topup'");
    // The chain a send went out on ("monthly" sends cover Asset Chain, BNB Chain and Base). Older rows have none.
    await database.query("ALTER TABLE gas_topups ADD COLUMN IF NOT EXISTS chain_id INTEGER");
  })().catch((error) => { tablesReady = null; throw error; });
  return tablesReady;
}

function publicClient() {
  return createPublicClient({ transport: http(getRpcUrl(), { timeout: 10_000, retryCount: 1 }) });
}

export type WalletGas = OperatingWallet & {
  balanceRwa: string | null; dailyUseRwa: string | null; daysLeft: number | null;
};

async function snapshotsFor(addresses: readonly string[]): Promise<Map<string, Snapshot[]>> {
  const result = new Map<string, Snapshot[]>();
  if (addresses.length === 0) return result;
  const rows = await database.query<{ address: string; day: Date; balance_wei: string }>(
    `SELECT address, day, balance_wei::text FROM wallet_gas_snapshots
      WHERE network = $1 AND address = ANY($2::text[]) AND day >= CURRENT_DATE - 10 ORDER BY day ASC`,
    [NETWORK.name, addresses.map((value) => value.toLowerCase())],
  );
  for (const row of rows.rows) {
    const list = result.get(row.address) ?? [];
    list.push({ day: new Date(row.day).toISOString().slice(0, 10), balanceWei: BigInt(row.balance_wei.split(".")[0]) });
    result.set(row.address, list);
  }
  return result;
}

/** Every operating wallet's balance and how long it lasts. For the owner's gas dashboard. */
export async function readWalletGas(): Promise<WalletGas[]> {
  const wallets = await walletsToWatch();
  if (wallets.length === 0) return [];
  await ensureTables().catch(() => undefined);
  const client = publicClient();
  const [balances, history] = await Promise.all([
    Promise.all(wallets.map((wallet) => client.getBalance({ address: wallet.address }).catch(() => null))),
    snapshotsFor(wallets.map((wallet) => wallet.address)).catch(() => new Map<string, Snapshot[]>()),
  ]);
  return wallets.map((wallet, index) => {
    const balance = balances[index];
    const perDay = dailyUse(history.get(wallet.address.toLowerCase()) ?? []);
    return {
      ...wallet,
      balanceRwa: balance === null ? null : formatEther(balance),
      dailyUseRwa: perDay === null ? null : formatEther(perDay),
      daysLeft: balance === null ? null : daysLeft(balance, perDay),
    };
  });
}

/** The top-up wallet's account, when GAS_TOPUP_PRIVATE_KEY is set (weeklyGas.ts checks it is the owner's top-up wallet). */
export function reserveAccount(env: NodeJS.ProcessEnv = process.env) {
  const key = env.GAS_TOPUP_PRIVATE_KEY?.trim();
  if (!key || !HEX_KEY.test(key)) return null;
  try { return privateKeyToAccount(key as Hex); } catch { return null; }
}

/**
 * Hourly: records today's balance of every operating wallet, for the owner's gas dashboard (how long each wallet lasts),
 * and tells the owner on Telegram when one is running low (at most once a day per wallet and level).
 * Gas itself goes out on the owner's schedule from the top-up wallet (weeklyGas.ts). Never throws.
 */
export async function runGasCheck(): Promise<{ recorded: number }> {
  const summary = { recorded: 0 };
  const wallets = await walletsToWatch();
  if (wallets.length === 0) return summary;
  try {
    await ensureTables();
    const client = publicClient();
    const balances = await Promise.all(wallets.map((wallet) => client.getBalance({ address: wallet.address }).catch(() => null)));
    for (const [index, wallet] of wallets.entries()) {
      const balance = balances[index];
      if (balance === null) continue;
      await database.query(
        `INSERT INTO wallet_gas_snapshots (network, address, day, balance_wei) VALUES ($1, lower($2), CURRENT_DATE, $3)
         ON CONFLICT (network, address, day) DO UPDATE SET balance_wei = EXCLUDED.balance_wei, recorded_at = NOW()`,
        [NETWORK.name, wallet.address, balance.toString()],
      );
      summary.recorded += 1;
    }
    await database.query("DELETE FROM wallet_gas_snapshots WHERE network = $1 AND day < CURRENT_DATE - 35", [NETWORK.name]);
    await alertLowGas(wallets, balances);
  } catch (error) {
    console.warn("Gas check skipped:", error instanceof Error ? error.message : "unknown error");
  }
  return summary;
}
