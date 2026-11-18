import { createHash } from "node:crypto";
import { createPublicClient, createWalletClient, defineChain, getAddress, http, parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";

/**
 * Test USDC faucet (testnet only). A dedicated faucet wallet, funded by the owner, sends a small
 * amount of the approved test USDC to a signed-in wallet:
 * - once per wallet every 24 hours, and at most 3 wallets per network address (IP) per day;
 * - only to wallets that already hold some RWA for gas, so the tokens can actually be used;
 * The faucet's key is used only here and only from the environment; it is never logged or returned.
 */

const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

export const FAUCET_COOLDOWN_HOURS = 24;
const MAX_WALLETS_PER_IP_PER_DAY = 3;
// Wallets need a little RWA to pay gas; 0.001 RWA is far below one transaction's worth on Enugu.
const MIN_GAS_WEI = 10n ** 15n;

export type FaucetConfig = {
  enabled: boolean;
  amountWhole: number;
  privateKey: Hex | null;
  reason: string | null;
};

/** Reads the faucet settings. Pure, so it can be tested. */
export function readFaucetConfig(env: NodeJS.ProcessEnv = process.env, isTestnet = NETWORK.name === "testnet"): FaucetConfig {
  const amountWhole = Math.min(100, Math.max(1, Math.trunc(Number(env.TEST_USDC_FAUCET_AMOUNT || "20")) || 20));
  const raw = env.TEST_USDC_FAUCET_PRIVATE_KEY?.trim();
  const privateKey = raw && /^0x[0-9a-fA-F]{64}$/.test(raw) ? (raw as Hex) : null;
  if (!isTestnet) return { enabled: false, amountWhole, privateKey: null, reason: "The faucet exists only on testnet." };
  if (!privateKey) return { enabled: false, amountWhole, privateKey: null, reason: "The faucet wallet is not set up yet." };
  return { enabled: true, amountWhole, privateKey, reason: null };
}

function ipFingerprint(ip: string | undefined): string {
  const salt = process.env.IP_HASH_SALT?.trim() || "asset-oracle-faucet";
  return createHash("sha256").update(`${salt}:${ip ?? "unknown"}`).digest("hex");
}

const chain = defineChain({
  id: NETWORK.chainId,
  name: NETWORK.chainName,
  nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
  rpcUrls: { default: { http: [getRpcUrl()] } },
  testnet: NETWORK.name === "testnet",
});

function clients(privateKey: Hex) {
  const transport = http(getRpcUrl(), { timeout: 15_000 });
  const account = privateKeyToAccount(privateKey);
  return {
    account,
    publicClient: createPublicClient({ chain, transport }),
    walletClient: createWalletClient({ account, chain, transport }),
  };
}

export async function initializeFaucetStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS test_usdc_faucet_claims (
      id BIGSERIAL PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      ip_fingerprint TEXT NOT NULL,
      amount_atomic NUMERIC(78, 0) NOT NULL,
      transaction_hash TEXT,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query("CREATE INDEX IF NOT EXISTS test_usdc_faucet_claims_wallet_idx ON test_usdc_faucet_claims (wallet_address, created_at)");
  await database.query("CREATE INDEX IF NOT EXISTS test_usdc_faucet_claims_ip_idx ON test_usdc_faucet_claims (ip_fingerprint, created_at)");
}

async function nextClaimAt(wallet: string): Promise<Date | null> {
  const result = await database.query<{ next_at: Date }>(
    `SELECT created_at + INTERVAL '${FAUCET_COOLDOWN_HOURS} hours' AS next_at FROM test_usdc_faucet_claims
      WHERE wallet_address = $1 AND status IN ('PENDING', 'SENT') AND created_at > NOW() - INTERVAL '${FAUCET_COOLDOWN_HOURS} hours'
      ORDER BY created_at DESC LIMIT 1`,
    [wallet.toLowerCase()],
  );
  return result.rows[0]?.next_at ?? null;
}

export type FaucetStatus = {
  enabled: boolean;
  amount: string;
  symbol: string;
  nextClaimAt: string | null;
};

export async function getFaucetStatus(wallet: string | null): Promise<FaucetStatus> {
  const config = readFaucetConfig();
  const next = config.enabled && wallet ? await nextClaimAt(wallet) : null;
  return {
    enabled: config.enabled,
    amount: String(config.amountWhole),
    symbol: NETWORK.feeToken.symbol,
    nextClaimAt: next ? next.toISOString() : null,
  };
}

export type FaucetClaimResult =
  | { ok: true; transactionHash: string; amount: string }
  | { ok: false; status: number; error: string; nextClaimAt?: string };

export async function claimTestUsdc(walletInput: string, ip: string | undefined): Promise<FaucetClaimResult> {
  const config = readFaucetConfig();
  if (!config.enabled || !config.privateKey) return { ok: false, status: 503, error: "The test USDC faucet is not available." };
  const wallet = getAddress(walletInput);
  const fingerprint = ipFingerprint(ip);
  const { account, publicClient, walletClient } = clients(config.privateKey);
  if (wallet.toLowerCase() === account.address.toLowerCase()) return { ok: false, status: 400, error: "That wallet cannot claim." };

  const gas = await publicClient.getBalance({ address: wallet });
  if (gas < MIN_GAS_WEI) {
    return { ok: false, status: 400, error: "Get some test RWA from the Asset Chain faucet first, so your wallet can pay for transactions." };
  }

  const token = getAddress(NETWORK.feeToken.address) as Address;
  const decimals = Number(await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }));
  const amount = parseUnits(String(config.amountWhole), decimals);

  // Reserve the claim inside one transaction so two quick taps can never both pass the limits.
  const client = await database.connect();
  let claimId: string;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`faucet:${wallet.toLowerCase()}`]);
    const recent = await client.query<{ next_at: Date }>(
      `SELECT created_at + INTERVAL '${FAUCET_COOLDOWN_HOURS} hours' AS next_at FROM test_usdc_faucet_claims
        WHERE wallet_address = $1 AND status IN ('PENDING', 'SENT') AND created_at > NOW() - INTERVAL '${FAUCET_COOLDOWN_HOURS} hours'
        ORDER BY created_at DESC LIMIT 1`,
      [wallet.toLowerCase()],
    );
    if (recent.rows[0]) {
      await client.query("ROLLBACK");
      return { ok: false, status: 429, error: "This wallet already claimed today.", nextClaimAt: recent.rows[0].next_at.toISOString() };
    }
    const perIp = await client.query<{ count: string }>(
      `SELECT COUNT(DISTINCT wallet_address)::text AS count FROM test_usdc_faucet_claims
        WHERE ip_fingerprint = $1 AND status IN ('PENDING', 'SENT') AND created_at > NOW() - INTERVAL '24 hours'`,
      [fingerprint],
    );
    if (Number(perIp.rows[0]?.count ?? 0) >= MAX_WALLETS_PER_IP_PER_DAY) {
      await client.query("ROLLBACK");
      return { ok: false, status: 429, error: "Too many claims from this network today. Please try again tomorrow." };
    }
    const inserted = await client.query<{ id: string }>(
      "INSERT INTO test_usdc_faucet_claims (wallet_address, ip_fingerprint, amount_atomic, status) VALUES ($1, $2, $3, 'PENDING') RETURNING id::text",
      [wallet.toLowerCase(), fingerprint, amount.toString()],
    );
    claimId = inserted.rows[0].id;
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  try {
    const hash = await walletClient.writeContract({ address: token, abi: erc20Abi, functionName: "transfer", args: [wallet, amount] });
    await database.query("UPDATE test_usdc_faucet_claims SET transaction_hash = $2 WHERE id = $1", [claimId, hash]);
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error("Transfer reverted");
    await database.query("UPDATE test_usdc_faucet_claims SET status = 'SENT' WHERE id = $1", [claimId]);
    return { ok: true, transactionHash: hash, amount: String(config.amountWhole) };
  } catch (error) {
    // A failed send frees the daily slot so the person can try again.
    await database.query("UPDATE test_usdc_faucet_claims SET status = 'FAILED' WHERE id = $1", [claimId]).catch(() => undefined);
    console.error("Test USDC faucet transfer failed:", error instanceof Error ? error.message.slice(0, 200) : "Unknown error");
    return { ok: false, status: 502, error: "The faucet could not send right now. Please try again in a minute." };
  }
}
