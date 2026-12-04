import {
  createPublicClient, createWalletClient, decodeEventLog, defineChain, erc20Abi, formatUnits, getAddress, http, parseAbi, parseAbiItem,
  type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { getFeeTokenDecimals } from "./feeToken.js";
import { notifyOnce } from "./telegramNotifier.js";
import { adminCard, shortAddress } from "./adminMessages.js";

/**
 * Holder bonus (welcome bonus): SHALOM holders and AssetClaw Genesis 625 NFT holders get the 1% trading fee back on
 * their first predictions, once per wallet per bonus (a wallet holding both gets both, one after the other).
 *
 * Nothing changes on-chain: the user stakes as normal and pays the fee; the bot refunds the fee in the stablecoin each
 * week from a separate bonus wallet (HOLDER_BONUS_PRIVATE_KEY), never the Treasury. Owllet's share is untouched.
 * Holdings are read on Asset Chain mainnet (where SHALOM and the NFT live) when claiming and again before each refund,
 * so a borrowed token doesn't keep paying. A monthly cap limits the total paid.
 */

export type BonusKind = "shalom" | "nft";
export const BONUS_KINDS: readonly BonusKind[] = ["shalom", "nft"];
const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;

export type HolderBonusSettings = {
  on: boolean;
  shalomToken: Address;
  shalomMin: number;
  nftContract: Address;
  predictions: number;
  monthlyCap: number;
  holdingsRpc: string;
};

function addressOr(value: string | undefined, fallback: string): Address {
  try { return getAddress((value?.trim() || fallback)); } catch { return getAddress(fallback); }
}
function positive(value: string | undefined, fallback: number, max: number): number {
  const number = Number(value?.trim() || fallback);
  return Number.isFinite(number) && number > 0 ? Math.min(number, max) : fallback;
}

/** Pure: the bonus settings. On once the bonus wallet key is set; HOLDER_BONUS_ENABLED=false turns it off. */
export function holderBonusSettings(env: NodeJS.ProcessEnv = process.env): HolderBonusSettings {
  return {
    on: env.HOLDER_BONUS_ENABLED?.trim().toLowerCase() !== "false" && HEX_KEY.test(env.HOLDER_BONUS_PRIVATE_KEY?.trim() ?? ""),
    shalomToken: addressOr(env.HOLDER_BONUS_SHALOM_TOKEN, "0xf20f989caf263c513f9183b4fed88f14fc04c8db"),
    shalomMin: positive(env.HOLDER_BONUS_SHALOM_MIN, 50_000, 1e15),
    nftContract: addressOr(env.HOLDER_BONUS_NFT_CONTRACT, "0x518673e084a25c0d2a186794f4da0f87543ac0e2"),
    predictions: Math.trunc(positive(env.HOLDER_BONUS_PREDICTIONS, 10, 1_000)),
    monthlyCap: positive(env.HOLDER_BONUS_MONTHLY_CAP_USDT, 50, 1_000_000),
    holdingsRpc: env.HOLDER_BONUS_HOLDINGS_RPC_URL?.trim() || "https://mainnet-rpc.assetchain.org",
  };
}

export function bonusWalletAddress(env: NodeJS.ProcessEnv = process.env): Address | null {
  const key = env.HOLDER_BONUS_PRIVATE_KEY?.trim();
  if (!key || !HEX_KEY.test(key)) return null;
  try { return privateKeyToAccount(key as Hex).address; } catch { return null; }
}

export type ClaimState = { kind: BonusKind; claimedAt: number; used: number };
export type StakeRef = { txHash: string; logIndex: number; at: number };

/**
 * Pure: which of a wallet's new stakes each bonus covers. Stakes go, oldest first, to the first claimed bonus (SHALOM
 * before NFT) that has predictions left and was claimed before the stake. Stakes no bonus covers are left out.
 */
export function assignStakes(claims: ClaimState[], stakes: StakeRef[], limit: number): Array<StakeRef & { kind: BonusKind }> {
  const left = new Map(claims.map((claim) => [claim.kind, Math.max(0, limit - claim.used)]));
  const ordered = [...claims].sort((a, b) => BONUS_KINDS.indexOf(a.kind) - BONUS_KINDS.indexOf(b.kind));
  const out: Array<StakeRef & { kind: BonusKind }> = [];
  for (const stake of [...stakes].sort((a, b) => a.at - b.at || a.logIndex - b.logIndex)) {
    const claim = ordered.find((item) => (left.get(item.kind) ?? 0) > 0 && item.claimedAt <= stake.at);
    if (!claim) continue;
    left.set(claim.kind, (left.get(claim.kind) ?? 0) - 1);
    out.push({ ...stake, kind: claim.kind });
  }
  return out;
}

/** Pure: start of the current calendar month (UTC), for the monthly cap. */
export function monthStart(now: number): Date {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

/** Pure: "2026-W49", the key for the weekly payout run. */
export function isoWeekKey(now: number): string {
  const date = new Date(now);
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7));
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((thursday.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

let tablesReady = false;
async function ensureTables() {
  if (tablesReady) return;
  await database.query(`
    CREATE TABLE IF NOT EXISTS holder_bonus_claims (
      network TEXT NOT NULL,
      wallet TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('shalom', 'nft')),
      claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (network, wallet, kind)
    )`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS holder_bonus_refunds (
      network TEXT NOT NULL,
      tx_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      wallet TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('shalom', 'nft')),
      fee_units NUMERIC(78, 0) NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('due', 'paid', 'skipped')),
      payout_tx TEXT,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      paid_at TIMESTAMPTZ,
      PRIMARY KEY (network, tx_hash, log_index)
    )`);
  await database.query("CREATE INDEX IF NOT EXISTS holder_bonus_refunds_wallet_idx ON holder_bonus_refunds (network, wallet)");
  tablesReady = true;
}

const holderAbi = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

/** Which bonuses the wallet qualifies for right now (read on Asset Chain mainnet). Null when the read failed. */
export async function readHoldings(wallet: Address, settings = holderBonusSettings()): Promise<Record<BonusKind, boolean> | null> {
  try {
    const client = createPublicClient({ transport: http(settings.holdingsRpc, { timeout: 10_000, retryCount: 1 }) });
    const [shalomBalance, shalomDecimals, nftBalance] = await Promise.all([
      client.readContract({ address: settings.shalomToken, abi: holderAbi, functionName: "balanceOf", args: [wallet] }),
      client.readContract({ address: settings.shalomToken, abi: holderAbi, functionName: "decimals" }),
      client.readContract({ address: settings.nftContract, abi: holderAbi, functionName: "balanceOf", args: [wallet] }),
    ]);
    return { shalom: Number(formatUnits(shalomBalance, Number(shalomDecimals))) >= settings.shalomMin, nft: nftBalance > 0n };
  } catch {
    return null;
  }
}

export type BonusStatus = {
  enabled: boolean;
  shalomMin: number;
  predictions: number;
  holdingsChecked: boolean;
  bonuses: Array<{ kind: BonusKind; eligible: boolean; claimed: boolean; used: number; refundedUsdt: string }>;
};

async function usedCounts(wallet: string): Promise<Map<string, { used: number; paid: bigint }>> {
  const rows = await database.query<{ kind: string; used: string; paid: string }>(
    `SELECT kind, COUNT(*)::text AS used, COALESCE(SUM(fee_units) FILTER (WHERE status = 'paid'), 0)::text AS paid
       FROM holder_bonus_refunds WHERE network = $1 AND wallet = lower($2) GROUP BY kind`,
    [NETWORK.name, wallet],
  );
  return new Map(rows.rows.map((row) => [row.kind, { used: Number(row.used), paid: BigInt(row.paid.split(".")[0] ?? "0") }]));
}

export async function holderBonusStatus(wallet: Address): Promise<BonusStatus> {
  const settings = holderBonusSettings();
  const empty: BonusStatus = { enabled: false, shalomMin: settings.shalomMin, predictions: settings.predictions, holdingsChecked: false, bonuses: [] };
  if (!settings.on) return empty;
  await ensureTables();
  const [holdings, claims, used] = await Promise.all([
    readHoldings(wallet, settings),
    database.query<{ kind: BonusKind }>("SELECT kind FROM holder_bonus_claims WHERE network = $1 AND wallet = lower($2)", [NETWORK.name, wallet]),
    usedCounts(wallet),
  ]);
  const claimed = new Set(claims.rows.map((row) => row.kind));
  const decimals = getFeeTokenDecimals() ?? 6;
  return {
    ...empty,
    enabled: true,
    holdingsChecked: holdings !== null,
    bonuses: BONUS_KINDS.map((kind) => ({
      kind,
      eligible: holdings?.[kind] ?? false,
      claimed: claimed.has(kind),
      used: used.get(kind)?.used ?? 0,
      refundedUsdt: formatUnits(used.get(kind)?.paid ?? 0n, decimals),
    })),
  };
}

/** Claims every bonus the wallet holds for and hasn't claimed. Once per wallet per bonus. */
export async function claimHolderBonus(wallet: Address): Promise<{ claimed: BonusKind[]; status: BonusStatus } | { error: string }> {
  const settings = holderBonusSettings();
  if (!settings.on) return { error: "The holder bonus isn't open right now." };
  await ensureTables();
  const holdings = await readHoldings(wallet, settings);
  if (!holdings) return { error: "We couldn't check your SHALOM and NFT balance right now. Try again in a minute." };
  const claimed: BonusKind[] = [];
  for (const kind of BONUS_KINDS) {
    if (!holdings[kind]) continue;
    const inserted = await database.query(
      "INSERT INTO holder_bonus_claims (network, wallet, kind) VALUES ($1, lower($2), $3) ON CONFLICT DO NOTHING",
      [NETWORK.name, wallet, kind],
    );
    if (inserted.rowCount === 1) claimed.push(kind);
  }
  return { claimed, status: await holderBonusStatus(wallet) };
}

const stakedEvent = parseAbiItem("event Staked(uint256 indexed marketId, address indexed user, bool yesSide, uint256 grossAmount, uint256 fee, uint256 netAmount)");

/** The trading fee paid in one stake, read from its transaction. Null when it can't be read. */
async function stakeFee(client: ReturnType<typeof createPublicClient>, manager: string, txHash: string, logIndex: number): Promise<bigint | null> {
  try {
    const receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
    const log = receipt.logs.find((item) => item.logIndex === logIndex && item.address.toLowerCase() === manager);
    if (!log) return null;
    const decoded = decodeEventLog({ abi: [stakedEvent], data: log.data, topics: log.topics });
    return decoded.args.fee;
  } catch {
    return null;
  }
}

export type PayoutSummary = { recorded: number; skipped: number; paidWallets: number; paidUnits: bigint; capReached: boolean };

/**
 * Weekly: records the new stakes each claimed bonus covers (re-checking holdings), then refunds what is due from the
 * bonus wallet, within the monthly cap. Never throws.
 */
export async function runHolderBonusPayouts(now = Date.now()): Promise<PayoutSummary> {
  const summary: PayoutSummary = { recorded: 0, skipped: 0, paidWallets: 0, paidUnits: 0n, capReached: false };
  const settings = holderBonusSettings();
  const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim().toLowerCase();
  const decimals = getFeeTokenDecimals();
  const key = process.env.HOLDER_BONUS_PRIVATE_KEY?.trim();
  if (!settings.on || !manager || decimals === null || !key) return summary;
  try {
    await ensureTables();
    const client = createPublicClient({ transport: http(getRpcUrl(), { timeout: 15_000, retryCount: 1 }) });

    // 1. Record which new stakes each bonus covers.
    const claimRows = await database.query<{ wallet: string; kind: BonusKind; claimed_at: Date }>(
      "SELECT wallet, kind, claimed_at FROM holder_bonus_claims WHERE network = $1 ORDER BY wallet",
      [NETWORK.name],
    );
    const byWallet = new Map<string, Array<{ kind: BonusKind; claimedAt: number }>>();
    for (const row of claimRows.rows) {
      byWallet.set(row.wallet, [...(byWallet.get(row.wallet) ?? []), { kind: row.kind, claimedAt: new Date(row.claimed_at).getTime() }]);
    }
    for (const [wallet, claims] of byWallet) {
      const used = await usedCounts(wallet);
      const states: ClaimState[] = claims.map((claim) => ({ ...claim, used: used.get(claim.kind)?.used ?? 0 }));
      if (states.every((state) => state.used >= settings.predictions)) continue;
      const earliest = new Date(Math.min(...states.map((state) => state.claimedAt)));
      const events = await database.query<{ tx_hash: string; log_index: number; block_timestamp: Date }>(
        `SELECT e.tx_hash, e.log_index, e.block_timestamp FROM onchain_stats_events e
          WHERE e.chain_id = $1 AND e.manager_address = $2 AND e.event_name = 'Staked' AND e.wallet_address = $3 AND e.block_timestamp >= $4
            AND NOT EXISTS (SELECT 1 FROM holder_bonus_refunds r WHERE r.network = $5 AND r.tx_hash = e.tx_hash AND r.log_index = e.log_index)
          ORDER BY e.block_timestamp, e.log_index LIMIT 50`,
        [NETWORK.chainId, manager, wallet, earliest, NETWORK.name],
      );
      const covered = assignStakes(states, events.rows.map((row) => ({
        txHash: row.tx_hash, logIndex: row.log_index, at: new Date(row.block_timestamp).getTime(),
      })), settings.predictions);
      if (covered.length === 0) continue;
      const holdings = await readHoldings(getAddress(wallet), settings);
      if (!holdings) continue; // try again next week rather than skip on a failed read
      for (const stake of covered) {
        const fee = await stakeFee(client, manager, stake.txHash, stake.logIndex);
        if (fee === null) continue;
        const status = holdings[stake.kind] ? "due" : "skipped";
        const inserted = await database.query(
          `INSERT INTO holder_bonus_refunds (network, tx_hash, log_index, wallet, kind, fee_units, status)
           VALUES ($1, lower($2), $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
          [NETWORK.name, stake.txHash, stake.logIndex, wallet, stake.kind, fee.toString(), status],
        );
        if (inserted.rowCount === 1) {
          if (status === "due") summary.recorded += 1; else summary.skipped += 1;
        }
      }
    }

    // 2. Pay what is due, within the monthly cap.
    const capUnits = BigInt(Math.round(settings.monthlyCap * 10 ** decimals));
    const paidThisMonth = await database.query<{ total: string }>(
      "SELECT COALESCE(SUM(fee_units), 0)::text AS total FROM holder_bonus_refunds WHERE network = $1 AND status = 'paid' AND paid_at >= $2",
      [NETWORK.name, monthStart(now)],
    );
    let capLeft = capUnits - BigInt(paidThisMonth.rows[0]?.total.split(".")[0] ?? "0");
    const due = await database.query<{ wallet: string; total: string }>(
      "SELECT wallet, SUM(fee_units)::text AS total FROM holder_bonus_refunds WHERE network = $1 AND status = 'due' GROUP BY wallet ORDER BY MIN(recorded_at)",
      [NETWORK.name],
    );
    if (due.rows.length === 0) return summary;
    const account = privateKeyToAccount(key as Hex);
    const token = NETWORK.feeToken.address as Address;
    let balance = await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
    const chain = defineChain({
      id: NETWORK.chainId, name: NETWORK.chainName,
      nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
      rpcUrls: { default: { http: [getRpcUrl()] } },
    });
    const walletClient = createWalletClient({ account, chain, transport: http(getRpcUrl()) });
    const paidRows: string[][] = [];
    for (const row of due.rows) {
      const amount = BigInt(row.total.split(".")[0] ?? "0");
      if (amount <= 0n) continue;
      if (amount > capLeft) { summary.capReached = true; break; }
      if (amount > balance) {
        await notifyOnce(`holder-bonus-empty:${isoWeekKey(now)}`, adminCard({
          icon: "🎁", title: `Holder bonus wallet is low on ${NETWORK.feeToken.symbol}`,
          lines: ["Refunds are waiting to be paid."],
          facts: [["Bonus wallet", account.address], ["Balance", `${formatUnits(balance, decimals)} ${NETWORK.feeToken.symbol}`], ["Next refund", `${formatUnits(amount, decimals)} ${NETWORK.feeToken.symbol}`]],
          action: `Send ${NETWORK.feeToken.symbol} to the bonus wallet.`,
        }), "admin");
        break;
      }
      try {
        const hash = await walletClient.writeContract({ address: token, abi: erc20Abi, functionName: "transfer", args: [getAddress(row.wallet), amount] });
        const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 60_000 });
        if (receipt.status !== "success") continue;
        await database.query(
          "UPDATE holder_bonus_refunds SET status = 'paid', payout_tx = lower($3), paid_at = NOW() WHERE network = $1 AND wallet = $2 AND status = 'due'",
          [NETWORK.name, row.wallet, hash],
        );
        capLeft -= amount;
        balance -= amount;
        summary.paidWallets += 1;
        summary.paidUnits += amount;
        paidRows.push([shortAddress(row.wallet), `${Number(formatUnits(amount, decimals)).toFixed(2)} ${NETWORK.feeToken.symbol}`]);
      } catch (error) {
        console.warn(`Holder bonus refund to ${row.wallet} failed:`, error instanceof Error ? error.message : "unknown error");
      }
    }
    if (summary.paidWallets > 0 || summary.capReached) {
      await notifyOnce(`holder-bonus:${isoWeekKey(now)}`, adminCard({
        icon: "🎁", title: `Holder bonus: ${Number(formatUnits(summary.paidUnits, decimals)).toFixed(2)} ${NETWORK.feeToken.symbol} refunded to ${summary.paidWallets} wallet${summary.paidWallets === 1 ? "" : "s"}`,
        lines: ["Trading fees refunded to SHALOM and AssetClaw NFT holders this week."],
        table: { columns: [{ header: "Wallet", width: 13 }, { header: "Refunded", width: 12 }], rows: paidRows },
        action: summary.capReached ? "The monthly cap is reached; the rest waits for next month. Raise HOLDER_BONUS_MONTHLY_CAP_USDT on Render to pay it now." : undefined,
      }), "admin");
    }
  } catch (error) {
    console.warn("Holder bonus run skipped:", error instanceof Error ? error.message : "unknown error");
  }
  return summary;
}

/** Owner view: settings, the bonus wallet, this month's total and the latest refunds. */
export async function holderBonusOverview(now = Date.now()) {
  const settings = holderBonusSettings();
  const decimals = getFeeTokenDecimals() ?? 6;
  const address = bonusWalletAddress();
  const base = {
    enabled: settings.on, wallet: address, shalomMin: settings.shalomMin, nftContract: settings.nftContract,
    shalomToken: settings.shalomToken, predictions: settings.predictions, monthlyCapUsdt: settings.monthlyCap,
  };
  if (!settings.on) return { ...base, balanceUsdt: null, paidThisMonthUsdt: "0", dueUsdt: "0", claims: { shalom: 0, nft: 0 }, recent: [] };
  await ensureTables();
  const client = createPublicClient({ transport: http(getRpcUrl(), { timeout: 10_000, retryCount: 1 }) });
  const [balance, month, due, claims, recent] = await Promise.all([
    address ? client.readContract({ address: NETWORK.feeToken.address as Address, abi: erc20Abi, functionName: "balanceOf", args: [address] }).catch(() => null) : null,
    database.query<{ total: string }>("SELECT COALESCE(SUM(fee_units), 0)::text AS total FROM holder_bonus_refunds WHERE network = $1 AND status = 'paid' AND paid_at >= $2", [NETWORK.name, monthStart(now)]),
    database.query<{ total: string }>("SELECT COALESCE(SUM(fee_units), 0)::text AS total FROM holder_bonus_refunds WHERE network = $1 AND status = 'due'", [NETWORK.name]),
    database.query<{ kind: BonusKind; n: string }>("SELECT kind, COUNT(*)::text AS n FROM holder_bonus_claims WHERE network = $1 GROUP BY kind", [NETWORK.name]),
    database.query<{ wallet: string; kind: BonusKind; fee_units: string; status: string; payout_tx: string | null; recorded_at: Date }>(
      "SELECT wallet, kind, fee_units::text, status, payout_tx, recorded_at FROM holder_bonus_refunds WHERE network = $1 ORDER BY recorded_at DESC LIMIT 30",
      [NETWORK.name]),
  ]);
  const units = (raw: string | undefined) => formatUnits(BigInt((raw ?? "0").split(".")[0] ?? "0"), decimals);
  const claimCount = Object.fromEntries(claims.rows.map((row) => [row.kind, Number(row.n)]));
  return {
    ...base,
    balanceUsdt: balance === null ? null : formatUnits(balance, decimals),
    paidThisMonthUsdt: units(month.rows[0]?.total),
    dueUsdt: units(due.rows[0]?.total),
    claims: { shalom: claimCount.shalom ?? 0, nft: claimCount.nft ?? 0 },
    recent: recent.rows.map((row) => ({
      wallet: row.wallet, kind: row.kind, feeUsdt: units(row.fee_units), status: row.status, payoutTx: row.payout_tx,
      at: new Date(row.recorded_at).toISOString(),
    })),
  };
}
