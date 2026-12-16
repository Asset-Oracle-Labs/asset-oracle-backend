import { database } from "../config/database.js";
import { NETWORK, type NetworkName } from "../config/network.js";

/**
 * Prepaid credits for AI agents that call Asset Oracle's MCP connector (owner, 16 Dec 2026). A developer sends one of
 * the credit packs in the network's stablecoin from their own wallet to the Treasury, the backend checks the payment
 * on-chain (the same check as a paid API plan) and adds the amount to that wallet's balance. Each paid connector call
 * then takes its price from the balance of the wallet that owns the agent's API key.
 *
 * Balances are kept in millionths of a token ("micro"), whatever the token's decimals on the chain, so 1 USDT = 1,000,000
 * micro and the cheapest call (0.001) is 1,000 micro.
 */

export const MICRO_PER_TOKEN = 1_000_000n;
/** Whole tokens per pack. A fixed list, so the payment check can match the exact amount sent. */
export const CREDIT_PACKS = [1, 5, 25, 100] as const;
export type CreditPack = (typeof CREDIT_PACKS)[number];

export function isCreditPack(value: unknown): value is CreditPack {
  return typeof value === "number" && (CREDIT_PACKS as readonly number[]).includes(value);
}

/** The exact amount to send for a pack, in the token's smallest unit. */
export function packAtomic(pack: CreditPack, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Invalid token decimals.");
  return BigInt(pack) * 10n ** BigInt(decimals);
}

/** "0.005" from 5,000 micro; "12" from 12,000,000. */
export function formatMicro(micro: bigint | number): string {
  const value = BigInt(micro);
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const whole = abs / MICRO_PER_TOKEN;
  const fraction = (abs % MICRO_PER_TOKEN).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Whether credits can be bought here. Default: on for testnet (the trial), off for mainnet until the owner switches it on. */
export function agentCreditsEnabled(env: NodeJS.ProcessEnv = process.env, network: NetworkName = NETWORK.name): boolean {
  const value = env.AGENT_CREDITS_ENABLED?.trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return network === "testnet";
}

export async function initializeAgentCreditStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS agent_credit_balances (
      wallet_address TEXT PRIMARY KEY,
      balance_micro BIGINT NOT NULL DEFAULT 0 CHECK (balance_micro >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  // One row per on-chain payment. A transaction can only ever be used once.
  await database.query(`
    CREATE TABLE IF NOT EXISTS agent_credit_payments (
      id BIGSERIAL PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      tx_hash TEXT NOT NULL UNIQUE,
      token_address TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      credited_micro BIGINT NOT NULL,
      paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await database.query(`CREATE INDEX IF NOT EXISTS agent_credit_payments_wallet_idx ON agent_credit_payments (wallet_address, paid_at DESC)`);
  // Paid calls by day, per wallet and tool, so the owner can see what agents use and pay for.
  await database.query(`
    CREATE TABLE IF NOT EXISTS agent_paid_calls (
      subject TEXT NOT NULL,
      day DATE NOT NULL,
      tool TEXT NOT NULL,
      via TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      spent_micro BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (subject, day, tool, via)
    )`);
  // The daily free allowance of paid calls, per wallet (agents with a key) or per address (agents without one).
  await database.query(`
    CREATE TABLE IF NOT EXISTS agent_free_calls (
      subject TEXT NOT NULL,
      day DATE NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (subject, day)
    )`);
  // Pruned with the rest of the old usage rows: allowance rows older than a week are no longer read.
  await database.query(`DELETE FROM agent_free_calls WHERE day < CURRENT_DATE - 7`);
}

export async function creditBalance(wallet: string): Promise<bigint> {
  const r = await database.query(`SELECT balance_micro FROM agent_credit_balances WHERE wallet_address=$1`, [wallet.toLowerCase()]);
  return r.rows[0] ? BigInt(r.rows[0].balance_micro) : 0n;
}

/**
 * Records a verified pack payment and adds it to the wallet's balance, in one transaction.
 * Returns the new balance, or { duplicate: true } when the transaction was already used.
 */
export async function recordCreditPayment(input: {
  wallet: string; chainId: number; txHash: string; tokenAddress: string; amountAtomic: string; creditedMicro: bigint;
}): Promise<{ balanceMicro: bigint } | { duplicate: true }> {
  const owner = input.wallet.toLowerCase();
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO agent_credit_payments (wallet_address, chain_id, tx_hash, token_address, amount_atomic, credited_micro)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tx_hash) DO NOTHING RETURNING id`,
      [owner, input.chainId, input.txHash.toLowerCase(), input.tokenAddress.toLowerCase(), input.amountAtomic, input.creditedMicro.toString()]);
    if (inserted.rowCount !== 1) {
      await client.query("ROLLBACK");
      return { duplicate: true };
    }
    const balance = await client.query(
      `INSERT INTO agent_credit_balances (wallet_address, balance_micro) VALUES ($1, $2)
       ON CONFLICT (wallet_address) DO UPDATE SET balance_micro = agent_credit_balances.balance_micro + EXCLUDED.balance_micro, updated_at = NOW()
       RETURNING balance_micro`, [owner, input.creditedMicro.toString()]);
    await client.query("COMMIT");
    return { balanceMicro: BigInt(balance.rows[0].balance_micro) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Takes `micro` from the wallet's balance if it has enough. Returns the balance left, or null when it hasn't. */
export async function spendCredits(wallet: string, micro: bigint): Promise<bigint | null> {
  const r = await database.query(
    `UPDATE agent_credit_balances SET balance_micro = balance_micro - $2, updated_at = NOW()
     WHERE wallet_address=$1 AND balance_micro >= $2 RETURNING balance_micro`, [wallet.toLowerCase(), micro.toString()]);
  return r.rows[0] ? BigInt(r.rows[0].balance_micro) : null;
}

/** Gives back credits taken for a call that then failed. */
export async function refundCredits(wallet: string, micro: bigint): Promise<void> {
  await database.query(
    `UPDATE agent_credit_balances SET balance_micro = balance_micro + $2, updated_at = NOW() WHERE wallet_address=$1`,
    [wallet.toLowerCase(), micro.toString()]);
}

/** Uses one of today's free paid calls if any are left (UTC day). Returns the number used including this one, or null. */
export async function useFreeCall(subject: string, perDay: number): Promise<number | null> {
  if (perDay <= 0) return null;
  const r = await database.query(
    `INSERT INTO agent_free_calls (subject, day, calls) VALUES ($1, CURRENT_DATE, 1)
     ON CONFLICT (subject, day) DO UPDATE SET calls = agent_free_calls.calls + 1
     WHERE agent_free_calls.calls < $2 RETURNING calls`, [subject, perDay]);
  return r.rows[0] ? Number(r.rows[0].calls) : null;
}

/** Gives back a free call used by a call that then failed. */
export async function returnFreeCall(subject: string): Promise<void> {
  await database.query(`UPDATE agent_free_calls SET calls = GREATEST(calls - 1, 0) WHERE subject=$1 AND day=CURRENT_DATE`, [subject]);
}

export async function freeCallsUsed(subject: string): Promise<number> {
  const r = await database.query(`SELECT calls FROM agent_free_calls WHERE subject=$1 AND day=CURRENT_DATE`, [subject]);
  return r.rows[0] ? Number(r.rows[0].calls) : 0;
}

/** Counts a paid call that went through (for the owner's view of agent use). Never fails the call. */
export async function logPaidCall(subject: string, tool: string, via: string, micro: bigint): Promise<void> {
  await database.query(
    `INSERT INTO agent_paid_calls (subject, day, tool, via, calls, spent_micro) VALUES ($1, CURRENT_DATE, $2, $3, 1, $4)
     ON CONFLICT (subject, day, tool, via) DO UPDATE SET calls = agent_paid_calls.calls + 1, spent_micro = agent_paid_calls.spent_micro + EXCLUDED.spent_micro`,
    [subject, tool, via, micro.toString()]).catch(() => undefined);
}
