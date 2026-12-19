import { createPublicClient, createWalletClient, defineChain, fallback, formatUnits, http, isAddress, type PublicClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { getEnabledEvmChains, type EvmChainConfig } from "../config/chainRegistry.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { notifyOnce } from "./telegramNotifier.js";
import { adminCard, shortAddress } from "./adminMessages.js";
import { ensureTables, reserveAccount } from "./opsMonitor.js";
import {
  MONTHLY_GAS_DAY, expectedTopUpWallet, gasPeriod, gasSchedule, scheduledAmount, weeklyGasOn, weeklyRecipients, type GasRecipient,
} from "./weeklyGasRules.js";

/**
 * Scheduled gas from the top-up wallet (GAS_TOPUP_PRIVATE_KEY, which must be the owner's top-up wallet) to each
 * operating wallet on every chain this service runs:
 * - testnet (Asset Chain Enugu): every Saturday from 00:00 Lagos time, the same amount to every wallet;
 * - mainnet (Asset Chain, BNB Chain, Base): on the 3rd of every month from 00:00 Lagos time, an amount per role.
 * Called by the hourly ops check, so a wallet missed at 00:00 (a failed send, an RPC that was down) is sent later the
 * same day. Each wallet gets at most one send per chain per Saturday (weekly) or per month (monthly). Never throws.
 */
export async function runWeeklyGas(now = Date.now()): Promise<{ sent: number; chains: number }> {
  const summary = { sent: 0, chains: 0 };
  if (!weeklyGasOn()) return summary;
  const dueChains = chainsToFund()
    .map((chain) => ({ chain, period: gasPeriod(chain.chainId, now) }))
    .filter((entry): entry is { chain: EvmChainConfig; period: string } => entry.period !== null);
  if (dueChains.length === 0) return summary;
  const dayKey = dueChains[0].period; // the key for the warnings below: one per period the sends are due
  try {
    await ensureTables();
    const reserve = reserveAccount();
    if (!reserve) {
      await notifyOnce(`gas-no-key:${dayKey}`, adminCard({
        icon: "⛽", title: "Scheduled gas was not sent",
        lines: ["The top-up wallet's key is missing on this service."],
        facts: [["Top-up wallet", expectedTopUpWallet()], ["Missing setting", "GAS_TOPUP_PRIVATE_KEY"]],
        action: "Add GAS_TOPUP_PRIVATE_KEY in this service's Environment on Render.",
      }), "admin");
      return summary;
    }
    if (reserve.address.toLowerCase() !== expectedTopUpWallet()) {
      await notifyOnce(`gas-wrong-key:${dayKey}`, adminCard({
        icon: "⛽", title: "Scheduled gas was not sent",
        lines: ["GAS_TOPUP_PRIVATE_KEY belongs to a different wallet from the top-up wallet, so nothing was sent."],
        facts: [["Key's wallet", reserve.address], ["Top-up wallet", expectedTopUpWallet()]],
        action: "Put the top-up wallet's key in GAS_TOPUP_PRIVATE_KEY.",
      }), "admin");
      return summary;
    }
    for (const { chain, period } of dueChains) {
      try {
        summary.sent += await fundChain(chain, reserve, period, now);
        summary.chains += 1;
      } catch (error) {
        console.warn(`Scheduled gas on ${chain.name} skipped:`, error instanceof Error ? error.message : "unknown error");
      }
    }
  } catch (error) {
    console.warn("Scheduled gas skipped:", error instanceof Error ? error.message : "unknown error");
  }
  return summary;
}

/** Testnet: only this service's own chain. Mainnet: every enabled mainnet chain in the registry. */
function chainsToFund(): EvmChainConfig[] {
  return getEnabledEvmChains().filter((chain) =>
    NETWORK.name === "mainnet" ? chain.environment === "mainnet" : chain.chainId === NETWORK.chainId);
}

const SEAT_ABI = [
  { type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "validators", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
] as const;
const ZERO = "0x0000000000000000000000000000000000000000";

/** The validators seated on this chain's Verify. Empty when the chain has no Verify or the read fails. */
async function seatedValidators(client: PublicClient, chain: EvmChainConfig): Promise<string[]> {
  try {
    let verify: string | undefined = chain.contracts.verify;
    if (!verify) {
      const manager = chain.contracts.marketManager ?? (chain.default ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim() : undefined);
      if (!manager || !isAddress(manager)) return [];
      verify = await client.readContract({ address: manager, abi: SEAT_ABI, functionName: "verify" });
    }
    if (!verify || !isAddress(verify) || verify.toLowerCase() === ZERO) return [];
    const seats = await Promise.all([0n, 1n, 2n, 3n, 4n].map((seat) =>
      client.readContract({ address: verify as `0x${string}`, abi: SEAT_ABI, functionName: "validators", args: [seat] }).catch(() => ZERO)));
    return seats.filter((address) => address.toLowerCase() !== ZERO);
  } catch {
    return [];
  }
}

function show(value: bigint, decimals: number, symbol: string): string {
  return `${formatUnits(value, decimals)} ${symbol}`;
}

async function fundChain(chain: EvmChainConfig, reserve: PrivateKeyAccount, period: string, now: number): Promise<number> {
  const { decimals, symbol } = chain.nativeCurrency;
  const schedule = gasSchedule(chain.chainId);
  const kind = schedule; // gas_topups.kind: 'weekly' or 'monthly'
  const Schedule = schedule === "monthly" ? "Monthly" : "Weekly";
  const amountFor = (wallet: GasRecipient) => scheduledAmount(chain.chainId, wallet.role, decimals);
  if (!(["bot", "quick-rounds", "validator"] as const).some((role) => scheduledAmount(chain.chainId, role, decimals) > 0n)) return 0;

  const transport = fallback(chain.rpcUrls.map((url) => http(url, { timeout: 15_000, retryCount: 1 })));
  const client = createPublicClient({ transport }) as PublicClient;
  const actual = await client.getChainId();
  if (actual !== chain.chainId) throw new Error(`the RPC reports chain ${actual}, not ${chain.chainId}; nothing sent`);

  const recipients = weeklyRecipients({
    chainId: chain.chainId, isDefault: chain.default,
    onchainValidators: await seatedValidators(client, chain), topUpWallet: reserve.address,
  }).filter((wallet) => amountFor(wallet) > 0n);
  if (recipients.length === 0) return 0;

  // Weekly: one send per wallet per Lagos Saturday. Monthly: one send per wallet per Lagos month.
  const paid = await database.query<{ address: string }>(
    schedule === "monthly"
      ? `SELECT DISTINCT address FROM gas_topups WHERE network = $1 AND chain_id = $2 AND kind = 'monthly'
           AND to_char(sent_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') = $3`
      : `SELECT DISTINCT address FROM gas_topups WHERE network = $1 AND chain_id = $2 AND kind = 'weekly'
           AND (sent_at AT TIME ZONE 'Africa/Lagos')::date = $3::date`,
    [NETWORK.name, chain.chainId, period],
  );
  const done = new Set(paid.rows.map((row) => row.address));
  const due = recipients.filter((wallet) => !done.has(wallet.address.toLowerCase()));
  console.log(`${Schedule} gas on ${chain.name}: ${recipients.length} wallet(s), ${due.length} still due.`);
  if (due.length === 0) return 0;

  const viemChain = defineChain({
    id: chain.chainId, name: chain.name, nativeCurrency: chain.nativeCurrency,
    rpcUrls: { default: { http: [...chain.rpcUrls] } },
  });
  const sender = createWalletClient({ account: reserve, chain: viemChain, transport });
  const sentTo: GasRecipient[] = [];
  for (const [index, wallet] of due.entries()) {
    const amount = amountFor(wallet);
    const [balance, gasPrice] = await Promise.all([
      client.getBalance({ address: reserve.address }),
      client.getGasPrice().catch(() => 0n),
    ]);
    // Room for this transfer's fee (three times a plain transfer at today's price) plus a millionth of a coin.
    const margin = gasPrice * 21_000n * 3n + 10n ** BigInt(Math.max(0, decimals - 6));
    if (balance < amount + margin) {
      const left = due.slice(index);
      const stillToSend = left.reduce((total, next) => total + amountFor(next), 0n);
      await notifyOnce(`${kind}-gas-reserve-low:${chain.chainId}:${period}`, adminCard({
        icon: "⛽", title: `Top-up wallet too low for the ${kind} gas on ${chain.name}`,
        facts: [
          ["Top-up wallet", reserve.address],
          ["Left", show(balance, decimals, symbol)],
          ["Still to send", `${show(stillToSend, decimals, symbol)} to ${left.length} wallet${left.length === 1 ? "" : "s"}`],
        ],
        action: `Send ${symbol} on ${chain.name} to the top-up wallet. The rest goes out within the hour after it arrives${schedule === "monthly" ? `, if it is still the ${MONTHLY_GAS_DAY}rd` : ""}.`,
      }), "admin");
      break;
    }
    try {
      const hash = await sender.sendTransaction({ to: wallet.address, value: amount });
      // Recorded before waiting, so a slow receipt can never lead to a second send to the same wallet in this period.
      const row = await database.query<{ id: string }>(
        "INSERT INTO gas_topups (network, address, amount_wei, tx_hash, kind, chain_id) VALUES ($1, lower($2), $3, lower($4), $5, $6) RETURNING id::text AS id",
        [NETWORK.name, wallet.address, amount.toString(), hash, kind, chain.chainId],
      );
      const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 }).catch(() => null);
      if (receipt && receipt.status !== "success") {
        await database.query("DELETE FROM gas_topups WHERE id = $1::bigint", [row.rows[0]?.id]);
        continue;
      }
      sentTo.push(wallet);
    } catch (error) {
      console.warn(`${Schedule} gas to ${wallet.label} on ${chain.name} failed:`, error instanceof Error ? error.message : "unknown error");
    }
  }
  if (sentTo.length > 0) {
    await notifyOnce(`${kind}-gas:${chain.chainId}:${new Date(now).toISOString().slice(0, 13)}`, adminCard({
      icon: "⛽", title: `${Schedule} gas sent on ${chain.name} to ${sentTo.length} wallet${sentTo.length === 1 ? "" : "s"}`,
      lines: [schedule === "monthly" ? `From the top-up wallet, on the ${MONTHLY_GAS_DAY}rd of every month.` : "From the top-up wallet, every Saturday."],
      table: {
        columns: [{ header: "Wallet", width: 22 }, { header: "Address", width: 13 }, { header: "Sent", width: 14 }],
        rows: sentTo.map((wallet) => [wallet.label, shortAddress(wallet.address), show(amountFor(wallet), decimals, symbol)]),
      },
      tagOwner: false,
    }), "admin");
  }
  return sentTo.length;
}
