import { createPublicClient, createWalletClient, defineChain, fallback, formatUnits, http, isAddress, type PublicClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { getEnabledEvmChains, type EvmChainConfig } from "../config/chainRegistry.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { notifyOnce } from "./telegramNotifier.js";
import { adminCard, shortAddress } from "./adminMessages.js";
import { ensureTables, reserveAccount } from "./opsMonitor.js";
import { expectedTopUpWallet, lagosSaturday, weeklyAmount, weeklyGasOn, weeklyRecipients, type GasRecipient } from "./weeklyGasRules.js";

/**
 * Every Saturday from 00:00 Lagos time: the top-up wallet (GAS_TOPUP_PRIVATE_KEY, which must be the owner's top-up
 * wallet) sends each operating wallet its weekly gas on every chain this service runs: Asset Chain on testnet; Asset
 * Chain, BNB Chain and Base on mainnet. Called by the hourly ops check, so a wallet missed at 00:00 (a failed send, an
 * RPC that was down) is sent later the same Saturday. Each wallet gets at most one weekly send per chain per Saturday.
 * Never throws.
 */
export async function runWeeklyGas(now = Date.now()): Promise<{ sent: number; chains: number }> {
  const summary = { sent: 0, chains: 0 };
  if (!weeklyGasOn()) return summary;
  const saturday = lagosSaturday(now);
  if (!saturday) return summary;
  try {
    await ensureTables();
    const reserve = reserveAccount();
    if (!reserve) {
      await notifyOnce(`weekly-gas-no-key:${saturday}`, adminCard({
        icon: "⛽", title: "Weekly gas was not sent",
        lines: ["The top-up wallet's key is missing on this service."],
        facts: [["Top-up wallet", expectedTopUpWallet()], ["Missing setting", "GAS_TOPUP_PRIVATE_KEY"]],
        action: "Add GAS_TOPUP_PRIVATE_KEY in this service's Environment on Render.",
      }), "admin");
      return summary;
    }
    if (reserve.address.toLowerCase() !== expectedTopUpWallet()) {
      await notifyOnce(`weekly-gas-wrong-key:${saturday}`, adminCard({
        icon: "⛽", title: "Weekly gas was not sent",
        lines: ["GAS_TOPUP_PRIVATE_KEY belongs to a different wallet from the top-up wallet, so nothing was sent."],
        facts: [["Key's wallet", reserve.address], ["Top-up wallet", expectedTopUpWallet()]],
        action: "Put the top-up wallet's key in GAS_TOPUP_PRIVATE_KEY.",
      }), "admin");
      return summary;
    }
    for (const chain of chainsToFund()) {
      try {
        summary.sent += await fundChain(chain, reserve, saturday, now);
        summary.chains += 1;
      } catch (error) {
        console.warn(`Weekly gas on ${chain.name} skipped:`, error instanceof Error ? error.message : "unknown error");
      }
    }
  } catch (error) {
    console.warn("Weekly gas skipped:", error instanceof Error ? error.message : "unknown error");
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

async function fundChain(chain: EvmChainConfig, reserve: PrivateKeyAccount, saturday: string, now: number): Promise<number> {
  const { decimals, symbol } = chain.nativeCurrency;
  const amount = weeklyAmount(chain.chainId, decimals);
  if (amount === 0n) return 0;

  const transport = fallback(chain.rpcUrls.map((url) => http(url, { timeout: 15_000, retryCount: 1 })));
  const client = createPublicClient({ transport }) as PublicClient;
  const actual = await client.getChainId();
  if (actual !== chain.chainId) throw new Error(`the RPC reports chain ${actual}, not ${chain.chainId}; nothing sent`);

  const recipients = weeklyRecipients({
    chainId: chain.chainId, isDefault: chain.default,
    onchainValidators: await seatedValidators(client, chain), topUpWallet: reserve.address,
  });
  if (recipients.length === 0) return 0;

  const paid = await database.query<{ address: string }>(
    `SELECT DISTINCT address FROM gas_topups WHERE network = $1 AND chain_id = $2 AND kind = 'weekly'
       AND (sent_at AT TIME ZONE 'Africa/Lagos')::date = $3::date`,
    [NETWORK.name, chain.chainId, saturday],
  );
  const done = new Set(paid.rows.map((row) => row.address));
  const due = recipients.filter((wallet) => !done.has(wallet.address.toLowerCase()));
  console.log(`Weekly gas on ${chain.name}: ${recipients.length} wallet(s), ${due.length} still due, ${show(amount, decimals, symbol)} each.`);
  if (due.length === 0) return 0;

  const viemChain = defineChain({
    id: chain.chainId, name: chain.name, nativeCurrency: chain.nativeCurrency,
    rpcUrls: { default: { http: [...chain.rpcUrls] } },
  });
  const sender = createWalletClient({ account: reserve, chain: viemChain, transport });
  const sentTo: GasRecipient[] = [];
  for (const wallet of due) {
    const [balance, gasPrice] = await Promise.all([
      client.getBalance({ address: reserve.address }),
      client.getGasPrice().catch(() => 0n),
    ]);
    // Room for this transfer's fee (three times a plain transfer at today's price) plus a millionth of a coin.
    const margin = gasPrice * 21_000n * 3n + 10n ** BigInt(Math.max(0, decimals - 6));
    if (balance < amount + margin) {
      await notifyOnce(`weekly-gas-reserve-low:${chain.chainId}:${saturday}`, adminCard({
        icon: "⛽", title: `Top-up wallet too low for the weekly gas on ${chain.name}`,
        facts: [
          ["Top-up wallet", reserve.address],
          ["Left", show(balance, decimals, symbol)],
          ["Still to send", `${due.length - sentTo.length} × ${show(amount, decimals, symbol)}`],
        ],
        action: `Send ${symbol} on ${chain.name} to the top-up wallet. The rest goes out within the hour after it arrives.`,
      }), "admin");
      break;
    }
    try {
      const hash = await sender.sendTransaction({ to: wallet.address, value: amount });
      // Recorded before waiting, so a slow receipt can never lead to a second send to the same wallet this Saturday.
      const row = await database.query<{ id: string }>(
        "INSERT INTO gas_topups (network, address, amount_wei, tx_hash, kind, chain_id) VALUES ($1, lower($2), $3, lower($4), 'weekly', $5) RETURNING id::text AS id",
        [NETWORK.name, wallet.address, amount.toString(), hash, chain.chainId],
      );
      const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 }).catch(() => null);
      if (receipt && receipt.status !== "success") {
        await database.query("DELETE FROM gas_topups WHERE id = $1::bigint", [row.rows[0]?.id]);
        continue;
      }
      sentTo.push(wallet);
    } catch (error) {
      console.warn(`Weekly gas to ${wallet.label} on ${chain.name} failed:`, error instanceof Error ? error.message : "unknown error");
    }
  }
  if (sentTo.length > 0) {
    await notifyOnce(`weekly-gas:${chain.chainId}:${new Date(now).toISOString().slice(0, 13)}`, adminCard({
      icon: "⛽", title: `Weekly gas sent on ${chain.name} to ${sentTo.length} wallet${sentTo.length === 1 ? "" : "s"}`,
      lines: ["From the top-up wallet, every Saturday."],
      table: {
        columns: [{ header: "Wallet", width: 22 }, { header: "Address", width: 13 }, { header: "Sent", width: 14 }],
        rows: sentTo.map((wallet) => [wallet.label, shortAddress(wallet.address), show(amount, decimals, symbol)]),
      },
      tagOwner: false,
    }), "admin");
  }
  return sentTo.length;
}
