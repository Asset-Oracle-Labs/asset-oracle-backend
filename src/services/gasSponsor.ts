import { createPublicClient, createWalletClient, defineChain, erc20Abi, formatEther, http, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl, type NetworkName } from "../config/network.js";

/**
 * Gas for new users (Milestone 2): a one-time small amount of RWA so a new user with USDT but no RWA can make their
 * first transactions. It comes from GAS_SPONSOR_PRIVATE_KEY, a separate wallet the owner fills; never the Treasury.
 * Rules: once per wallet; only when the wallet holds almost no RWA and at least GAS_SPONSOR_MIN_USDT of the stablecoin
 * (so empty throwaway wallets get nothing); at most GAS_SPONSOR_DAILY_WALLETS wallets a day. On for mainnet by default
 * (GAS_SPONSOR_ENABLED overrides), and nothing is ever sent without the sponsor key.
 */
const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;

export function gasSponsorOn(env: NodeJS.ProcessEnv = process.env, _network: NetworkName = NETWORK.name): boolean {
  const setting = env.GAS_SPONSOR_ENABLED?.trim().toLowerCase();
  const switchedOn = setting !== "false"; // on for testnet and mainnet once the key is set; "false" turns it off
  return switchedOn && HEX_KEY.test(env.GAS_SPONSOR_PRIVATE_KEY?.trim() ?? "");
}

function rwa(value: string | undefined, fallback: string): bigint {
  try { const wei = parseEther((value?.trim() || fallback) as `${number}`); return wei > 0n ? wei : parseEther(fallback as `${number}`); }
  catch { return parseEther(fallback as `${number}`); }
}

export function sponsorSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    amountWei: rwa(env.GAS_SPONSOR_RWA, "0.05"),
    /** A wallet with at least this much RWA does not need help. */
    needsBelowWei: rwa(env.GAS_SPONSOR_NEEDS_BELOW_RWA, "0.005"),
    minStable: Math.max(0, Number(env.GAS_SPONSOR_MIN_USDT ?? "1") || 1),
    dailyWallets: Math.max(1, Math.trunc(Number(env.GAS_SPONSOR_DAILY_WALLETS ?? "100")) || 100),
  };
}

export type SponsorCheck =
  | { ok: true }
  | { ok: false; reason: "off" | "already" | "has-gas" | "no-funds" | "daily-limit" | "sponsor-empty" };

/** Pure: whether a wallet qualifies. */
export function sponsorDecision(input: {
  on: boolean; alreadySponsored: boolean; rwaWei: bigint; stableUnits: number; sponsoredToday: number;
  sponsorWei: bigint; settings: ReturnType<typeof sponsorSettings>;
}): SponsorCheck {
  if (!input.on) return { ok: false, reason: "off" };
  if (input.alreadySponsored) return { ok: false, reason: "already" };
  if (input.rwaWei >= input.settings.needsBelowWei) return { ok: false, reason: "has-gas" };
  if (input.stableUnits < input.settings.minStable) return { ok: false, reason: "no-funds" };
  if (input.sponsoredToday >= input.settings.dailyWallets) return { ok: false, reason: "daily-limit" };
  if (input.sponsorWei < input.settings.amountWei + parseEther("0.01")) return { ok: false, reason: "sponsor-empty" };
  return { ok: true };
}

let ready: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  ready ??= database.query(`
    CREATE TABLE IF NOT EXISTS gas_sponsorships (
      network TEXT NOT NULL,
      wallet TEXT NOT NULL,
      amount_wei NUMERIC(78, 0) NOT NULL,
      tx_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (network, wallet)
    )`).then(() => undefined).catch((error) => { ready = null; throw error; });
  return ready;
}

/** Sends the one-time gas to a signed-in wallet when it qualifies. Each wallet is reserved first, so it is never paid twice. */
export async function sponsorFirstGas(wallet: Address, stableAddress: Address, stableDecimals: number): Promise<{ ok: true; amountRwa: string; txHash: string } | Extract<SponsorCheck, { ok: false }>> {
  const on = gasSponsorOn();
  if (!on) return { ok: false, reason: "off" };
  await ensureTable();
  const settings = sponsorSettings();
  const account = privateKeyToAccount(process.env.GAS_SPONSOR_PRIVATE_KEY!.trim() as Hex);
  const client = createPublicClient({ transport: http(getRpcUrl(), { timeout: 10_000, retryCount: 1 }) });
  const [already, today, rwaWei, stableRaw, sponsorWei] = await Promise.all([
    database.query("SELECT 1 FROM gas_sponsorships WHERE network = $1 AND wallet = lower($2)", [NETWORK.name, wallet]),
    database.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM gas_sponsorships WHERE network = $1 AND created_at >= date_trunc('day', NOW())", [NETWORK.name]),
    client.getBalance({ address: wallet }),
    client.readContract({ address: stableAddress, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
    client.getBalance({ address: account.address }),
  ]);
  const decision = sponsorDecision({
    on, alreadySponsored: already.rows.length > 0, rwaWei, stableUnits: Number(stableRaw) / 10 ** stableDecimals,
    sponsoredToday: Number(today.rows[0]?.n ?? 0), sponsorWei, settings,
  });
  if (!decision.ok) return decision;
  // Reserve the wallet before sending, so two requests at once cannot both be paid.
  const reserved = await database.query(
    "INSERT INTO gas_sponsorships (network, wallet, amount_wei) VALUES ($1, lower($2), $3) ON CONFLICT DO NOTHING RETURNING wallet",
    [NETWORK.name, wallet, settings.amountWei.toString()],
  );
  if (reserved.rows.length === 0) return { ok: false, reason: "already" };
  try {
    const chain = defineChain({
      id: NETWORK.chainId, name: NETWORK.chainName,
      nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
      rpcUrls: { default: { http: [getRpcUrl()] } },
    });
    const sender = createWalletClient({ account, chain, transport: http(getRpcUrl()) });
    const hash = await sender.sendTransaction({ to: wallet, value: settings.amountWei });
    await database.query("UPDATE gas_sponsorships SET tx_hash = lower($3) WHERE network = $1 AND wallet = lower($2)", [NETWORK.name, wallet, hash]);
    return { ok: true, amountRwa: formatEther(settings.amountWei), txHash: hash };
  } catch (error) {
    // Nothing was sent: free the reservation so the wallet can try again.
    await database.query("DELETE FROM gas_sponsorships WHERE network = $1 AND wallet = lower($2) AND tx_hash IS NULL", [NETWORK.name, wallet]).catch(() => undefined);
    throw error;
  }
}
