import { createPublicClient, createWalletClient, defineChain, formatEther, getAddress, http, isAddress, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { notifyOnce } from "./telegramNotifier.js";
import { adminCard, shortAddress } from "./adminMessages.js";
import { weeklyGasOn } from "./weeklyGasRules.js";

/**
 * Milestone 1, "launch-ready": the gas of every operating wallet (bot, Quick Rounds operator, validators), how many
 * days it lasts, low-gas alerts, and optional automatic top-ups from a separate gas reserve wallet with a daily cap.
 *
 * The Treasury (the owner's MPCVault) never signs anything here. Top-ups come only from GAS_TOPUP_PRIVATE_KEY, a small
 * wallet the owner fills from the Treasury now and then; without that key nothing is ever sent.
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

function rwaWei(value: string | undefined, fallback: string): bigint {
  const raw = value?.trim() || fallback;
  try {
    const wei = parseEther(raw as `${number}`);
    return wei > 0n ? wei : parseEther(fallback as `${number}`);
  } catch {
    return parseEther(fallback as `${number}`);
  }
}

/** Below this a wallet is "low" (BOT_LOW_GAS_RWA, default 0.5 RWA). */
export function lowGasWei(env: NodeJS.ProcessEnv = process.env): bigint {
  return rwaWei(env.BOT_LOW_GAS_RWA, "0.5");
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

/** Pure: how much to send a low wallet, within what is left of today's cap. 0 when nothing should be sent. */
/**
 * Pure: each validator's daily gas share in wei: 0.2 RWA on testnet, 0.02 RWA on mainnet. GAS_VALIDATOR_DAILY_RWA sets
 * it for the network it runs on (0 turns it off).
 */
export function validatorDailyWei(env: NodeJS.ProcessEnv = process.env, network: string = NETWORK.name): bigint {
  const raw = env.GAS_VALIDATOR_DAILY_RWA?.trim();
  if (raw === undefined || raw === "") return parseEther(network === "testnet" ? "0.2" : "0.02");
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return parseEther(String(Math.min(value, 10)));
}

export function topUpAmount(balanceWei: bigint, low: bigint, target: bigint, capLeft: bigint): bigint {
  if (balanceWei >= low || target <= balanceWei || capLeft <= 0n) return 0n;
  const wanted = target - balanceWei;
  return wanted < capLeft ? wanted : capLeft;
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
    // "topup" = refill of a low wallet (counts toward the daily cap); "validator-daily" = the validators' daily share;
    // "weekly" / "monthly" = the scheduled gas from the top-up wallet (weeklyGas.ts).
    await database.query("ALTER TABLE gas_topups ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'topup'");
    // The chain a send went out on ("weekly" and "monthly" sends cover Asset Chain, BNB Chain and Base). Older rows have none.
    await database.query("ALTER TABLE gas_topups ADD COLUMN IF NOT EXISTS chain_id INTEGER");
  })().catch((error) => { tablesReady = null; throw error; });
  return tablesReady;
}

function publicClient() {
  return createPublicClient({ transport: http(getRpcUrl(), { timeout: 10_000, retryCount: 1 }) });
}

export type WalletGas = OperatingWallet & {
  balanceRwa: string | null; lowGas: boolean | null; dailyUseRwa: string | null; daysLeft: number | null;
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
  const low = lowGasWei();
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
      lowGas: balance === null ? null : balance < low,
      dailyUseRwa: perDay === null ? null : formatEther(perDay),
      daysLeft: balance === null ? null : daysLeft(balance, perDay),
    };
  });
}

/** The gas reserve wallet, when GAS_TOPUP_PRIVATE_KEY is set. */
export function reserveAccount(env: NodeJS.ProcessEnv = process.env) {
  const key = env.GAS_TOPUP_PRIVATE_KEY?.trim();
  if (!key || !HEX_KEY.test(key)) return null;
  try { return privateKeyToAccount(key as Hex); } catch { return null; }
}

export function gasReserveAddress(env: NodeJS.ProcessEnv = process.env): Address | null {
  return reserveAccount(env)?.address ?? null;
}

/**
 * Hourly: records today's balance of every operating wallet, warns the owner about low wallets (the bot's own alert
 * already covers the bot), and tops wallets up from the gas reserve when that is switched on. Never throws.
 */
export async function runGasCheck(now = Date.now()): Promise<{ recorded: number; alerted: number; toppedUp: number }> {
  const summary = { recorded: 0, alerted: 0, toppedUp: 0 };
  const wallets = await walletsToWatch();
  if (wallets.length === 0) return summary;
  try {
    await ensureTables();
    const client = publicClient();
    const low = lowGasWei();
    const gasPrice = await client.getGasPrice().catch(() => 1n);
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

    // With a zero gas price nothing needs RWA, so there is nothing to warn about or top up.
    if (gasPrice === 0n) return summary;

    const reserve = reserveAccount();
    // The scheduled send (weeklyGas.ts, weekly on testnet, monthly on mainnet) replaces the validators' daily share and the automatic refills; low-gas warnings stay.
    const weekly = weeklyGasOn();
    const refillFrom = weekly ? null : reserve;
    const target = rwaWei(process.env.GAS_TOPUP_TO_RWA, "2");
    const cap = rwaWei(process.env.GAS_TOPUP_DAILY_CAP_RWA, "5");
    let capLeft = 0n;
    if (refillFrom) {
      const sent = await database.query<{ total: string }>(
        "SELECT COALESCE(SUM(amount_wei), 0)::text AS total FROM gas_topups WHERE network = $1 AND kind = 'topup' AND sent_at >= date_trunc('day', NOW())",
        [NETWORK.name],
      );
      capLeft = cap - BigInt(sent.rows[0]?.total.split(".")[0] ?? "0");
    }
    const bucket = Math.floor(now / 21_600_000); // one warning per wallet every 6 hours

    // Daily share: every validator gets a fixed amount once per Lagos day from the gas reserve.
    const share = weekly ? 0n : validatorDailyWei();
    const validators = wallets.filter((wallet) => wallet.role === "validator");
    console.log(`Gas check: ${validators.length} validator(s) found, gas reserve ${reserve ? reserve.address : "not set (GAS_TOPUP_PRIVATE_KEY)"}.`);
    if (!reserve && share > 0n && validators.length > 0) {
      await notifyOnce(`validator-gas-no-reserve:${new Date(now + 3_600_000).toISOString().slice(0, 10)}`, adminCard({
        icon: "⛽", title: "Validators' daily gas is not being sent",
        lines: ["The gas reserve key is missing on this service, so no top-ups or daily gas can be sent."],
        facts: [["Validators found", String(validators.length)], ["Missing setting", "GAS_TOPUP_PRIVATE_KEY"]],
        action: "Add GAS_TOPUP_PRIVATE_KEY in this backend's Environment on Render (Admin → Guide has the steps).",
      }), "admin");
    }
    if (reserve && share > 0n && validators.length > 0) {
      const paidToday = await database.query<{ address: string }>(
        `SELECT DISTINCT address FROM gas_topups WHERE network = $1 AND kind = 'validator-daily'
           AND (sent_at AT TIME ZONE 'Africa/Lagos')::date = (NOW() AT TIME ZONE 'Africa/Lagos')::date`,
        [NETWORK.name],
      );
      const done = new Set(paidToday.rows.map((row) => row.address));
      const due = validators.filter((wallet) => !done.has(wallet.address.toLowerCase()));
      const sentTo: OperatingWallet[] = [];
      for (const validator of due) {
        const reserveBalance = await client.getBalance({ address: reserve.address }).catch(() => 0n);
        if (reserveBalance <= share + parseEther("0.01")) {
          await notifyOnce(`gas-reserve-low:${bucket}`, adminCard({
            icon: "⛽", title: "Gas reserve too low for the validators' daily gas",
            facts: [["Reserve", reserve.address], ["Left", `${Number(formatEther(reserveBalance)).toFixed(3)} ${NETWORK.nativeSymbol}`], ["Needed per validator", `${Number(formatEther(share)).toFixed(3)} ${NETWORK.nativeSymbol}`]],
            action: `Send ${NETWORK.nativeSymbol} to the gas reserve.`,
          }), "admin");
          break;
        }
        try {
          const chain = defineChain({
            id: NETWORK.chainId, name: NETWORK.chainName,
            nativeCurrency: { name: NETWORK.nativeSymbol, symbol: NETWORK.nativeSymbol, decimals: 18 },
            rpcUrls: { default: { http: [getRpcUrl()] } },
          });
          const sender = createWalletClient({ account: reserve, chain, transport: http(getRpcUrl()) });
          const hash = await sender.sendTransaction({ to: validator.address, value: share });
          const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 60_000 });
          if (receipt.status !== "success") continue;
          await database.query(
            "INSERT INTO gas_topups (network, address, amount_wei, tx_hash, kind) VALUES ($1, lower($2), $3, lower($4), 'validator-daily')",
            [NETWORK.name, validator.address, share.toString(), hash],
          );
          sentTo.push(validator);
          summary.toppedUp += 1;
        } catch (error) {
          console.warn(`Daily gas to ${validator.label} failed:`, error instanceof Error ? error.message : "unknown error");
        }
      }
      if (sentTo.length > 0) {
        await notifyOnce(`validator-daily-gas:${new Date(now).toISOString().slice(0, 13)}`, adminCard({
          icon: "⛽", title: `Daily validator gas sent to ${sentTo.length} validator${sentTo.length === 1 ? "" : "s"}`,
          lines: ["From the gas reserve, once a day."],
          table: {
            columns: [{ header: "Validator", width: 12 }, { header: "Wallet", width: 13 }, { header: "Sent", width: 10 }],
            rows: sentTo.map((wallet) => [wallet.label, shortAddress(wallet.address), `${Number(formatEther(share)).toFixed(3)} ${NETWORK.nativeSymbol}`]),
          },
          tagOwner: false,
        }), "admin");
      }
    }

    for (const [index, wallet] of wallets.entries()) {
      const balance = balances[index];
      if (balance === null || balance >= low) continue;
      const amount = refillFrom ? topUpAmount(balance, low, target, capLeft) : 0n;
      if (refillFrom && amount > 0n) {
        const reserveBalance = await client.getBalance({ address: refillFrom.address }).catch(() => 0n);
        if (reserveBalance > amount + parseEther("0.01")) {
          try {
            const chain = defineChain({
              id: NETWORK.chainId, name: NETWORK.chainName,
              nativeCurrency: { name: NETWORK.nativeSymbol, symbol: NETWORK.nativeSymbol, decimals: 18 },
              rpcUrls: { default: { http: [getRpcUrl()] } },
            });
            const wallet_ = createWalletClient({ account: refillFrom, chain, transport: http(getRpcUrl()) });
            const hash = await wallet_.sendTransaction({ to: wallet.address, value: amount });
            const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 60_000 });
            if (receipt.status === "success") {
              await database.query("INSERT INTO gas_topups (network, address, amount_wei, tx_hash) VALUES ($1, lower($2), $3, lower($4))",
                [NETWORK.name, wallet.address, amount.toString(), hash]);
              capLeft -= amount;
              summary.toppedUp += 1;
              await notifyOnce(`gas-topup:${hash}`, adminCard({
                icon: "⛽", title: `Topped up ${wallet.label}`,
                lines: ["It was low on gas, so the gas reserve refilled it."],
                facts: [
                  ["Wallet", wallet.address],
                  ["Sent", `${Number(formatEther(amount)).toFixed(3)} ${NETWORK.nativeSymbol}`],
                  ["Cap left today", `${Number(formatEther(capLeft > 0n ? capLeft : 0n)).toFixed(3)} ${NETWORK.nativeSymbol}`],
                ],
                tagOwner: false,
              }), "admin");
              continue;
            }
          } catch (error) {
            console.warn(`Gas top-up to ${wallet.label} failed:`, error instanceof Error ? error.message : "unknown error");
          }
        } else {
          await notifyOnce(`gas-reserve-low:${bucket}`, adminCard({
            icon: "⛽", title: `Gas reserve too low to top up ${wallet.label}`,
            facts: [["Reserve", refillFrom.address], ["Left", `${Number(formatEther(reserveBalance)).toFixed(3)} ${NETWORK.nativeSymbol}`]],
            action: `Send ${NETWORK.nativeSymbol} to the gas reserve from the Treasury.`,
          }), "admin");
        }
      }
      // The bot already warns about its own wallet; everyone else is warned here.
      if (wallet.role === "bot") continue;
      await notifyOnce(`low-gas:${wallet.address.toLowerCase()}:${bucket}`, adminCard({
        icon: "⛽", title: `${wallet.label} is low on gas`,
        facts: [["Wallet", wallet.address], ["Left", `${Number(formatEther(balance)).toFixed(3)} ${NETWORK.nativeSymbol}`]],
        lines: [refillFrom ? (capLeft <= 0n ? "Today's automatic top-up cap is used up." : "The automatic top-up did not go through.") : null],
        action: `Send ${NETWORK.nativeSymbol} to it.`,
      }), "admin");
      summary.alerted += 1;
    }
  } catch (error) {
    console.warn("Gas check skipped:", error instanceof Error ? error.message : "unknown error");
  }
  return summary;
}
