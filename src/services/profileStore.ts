import { database } from "../config/database.js";
import { createReferralCodeValue } from "./referralUtils.js";
import { referralExclusion } from "./referralEligibility.js";
import { referrerWindow, usernameKey } from "./profileRules.js";

/**
 * Wallet profiles: a username for every wallet (shown on leaderboards) and, for wallets that take part in referrals,
 * a personal referral code such as CHIDI. The personal code sits beside the wallet's original random link code in
 * referral_codes, so links already shared keep working, and a referral made with either code is the same referral.
 */
export async function initializeProfileStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS wallet_profiles (
      wallet TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      username_key TEXT NOT NULL UNIQUE,
      username_changed_at TIMESTAMPTZ,
      adult_confirmed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS referral_personal_codes (
      code TEXT PRIMARY KEY,
      owner_wallet TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export type WalletProfile = {
  wallet: string;
  username: string;
  referralCode: string | null;
  createdAt: string;
  usernameChangedAt: string | null;
};

export async function getProfile(wallet: string): Promise<WalletProfile | null> {
  const address = wallet.toLowerCase();
  const result = await database.query<{ username: string; created_at: Date; username_changed_at: Date | null; code: string | null }>(
    `SELECT p.username, p.created_at, p.username_changed_at, c.code
       FROM wallet_profiles p LEFT JOIN referral_personal_codes c ON c.owner_wallet = p.wallet
      WHERE p.wallet = $1`,
    [address],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    wallet: address,
    username: row.username,
    referralCode: row.code,
    createdAt: new Date(row.created_at).toISOString(),
    usernameChangedAt: row.username_changed_at ? new Date(row.username_changed_at).toISOString() : null,
  };
}

/** Usernames for a list of wallets (lower-case address → username). Wallets without one are left out. */
export async function usernamesFor(wallets: string[]): Promise<Map<string, string>> {
  const list = [...new Set(wallets.map((wallet) => wallet.toLowerCase()))];
  if (list.length === 0) return new Map();
  const result = await database.query<{ wallet: string; username: string }>(
    "SELECT wallet, username FROM wallet_profiles WHERE wallet = ANY($1::text[])",
    [list],
  );
  return new Map(result.rows.map((row) => [row.wallet, row.username]));
}

/** Adds `username` (or null) to each leaderboard row. */
export async function withUsernames<T extends { wallet: string }>(rows: T[]): Promise<Array<T & { username: string | null }>> {
  const names = await usernamesFor(rows.map((row) => row.wallet)).catch(() => new Map<string, string>());
  return rows.map((row) => ({ ...row, username: names.get(row.wallet.toLowerCase()) ?? null }));
}

/** Whether a username (capitals ignored) is held by another wallet. Also refuses another wallet's referral code. */
export async function usernameTaken(username: string, exceptWallet?: string): Promise<boolean> {
  const key = usernameKey(username);
  const except = exceptWallet?.toLowerCase() ?? "";
  const result = await database.query(
    `SELECT 1 FROM wallet_profiles WHERE username_key = $1 AND wallet <> $2
     UNION ALL SELECT 1 FROM referral_personal_codes WHERE code = upper($1) AND owner_wallet <> $2 LIMIT 1`,
    [key, except],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Whether a personal referral code (capitals ignored) is held, or is another wallet's username. */
export async function referralCodeTaken(code: string, exceptWallet?: string): Promise<boolean> {
  const except = exceptWallet?.toLowerCase() ?? "";
  const result = await database.query(
    `SELECT 1 FROM referral_personal_codes WHERE code = upper($1) AND owner_wallet <> $2
     UNION ALL SELECT 1 FROM referral_codes WHERE code = upper($1) AND owner_wallet <> $2
     UNION ALL SELECT 1 FROM wallet_profiles WHERE username_key = lower($1) AND wallet <> $2 LIMIT 1`,
    [code, except],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Finds whose code this is: a personal code (CHIDI) or an original link code. Returns the owner and the wallet's
 * original link code, which referral_attributions records, so both kinds of code count the same.
 */
export async function resolveReferralCode(code: string): Promise<{ ownerWallet: string; linkCode: string } | null> {
  const upper = code.trim().toUpperCase();
  if (!upper) return null;
  const original = await database.query<{ owner_wallet: string; code: string }>(
    "SELECT owner_wallet, code FROM referral_codes WHERE code = $1", [upper],
  );
  if (original.rows[0]) return { ownerWallet: original.rows[0].owner_wallet.toLowerCase(), linkCode: original.rows[0].code };
  const personal = await database.query<{ owner_wallet: string }>(
    "SELECT owner_wallet FROM referral_personal_codes WHERE code = $1", [upper],
  );
  if (!personal.rows[0]) return null;
  const owner = personal.rows[0].owner_wallet.toLowerCase();
  return { ownerWallet: owner, linkCode: await ensureLinkCode(owner) };
}

/** The wallet's original link code, made now if it has none (referral_attributions refers to it). */
export async function ensureLinkCode(wallet: string): Promise<string> {
  const address = wallet.toLowerCase();
  const inserted = await database.query<{ code: string }>(
    `INSERT INTO referral_codes (code, owner_wallet) VALUES ($1, $2)
     ON CONFLICT (owner_wallet) DO UPDATE SET owner_wallet = EXCLUDED.owner_wallet RETURNING code`,
    [createReferralCodeValue(), address],
  );
  return inserted.rows[0].code;
}

/** The code a wallet shares: its personal code when it has one, else its original link code, else null. */
export async function shareCodeOf(wallet: string): Promise<string | null> {
  const address = wallet.toLowerCase();
  const result = await database.query<{ code: string }>(
    `SELECT code FROM referral_personal_codes WHERE owner_wallet = $1
     UNION ALL SELECT code FROM referral_codes WHERE owner_wallet = $1 LIMIT 1`,
    [address],
  );
  return result.rows[0]?.code ?? null;
}

/** True once the wallet has staked on any market (its first prediction). */
export async function hasPredicted(wallet: string): Promise<boolean> {
  const result = await database.query(
    "SELECT 1 FROM onchain_stats_events WHERE event_name = 'Staked' AND lower(wallet_address::text) = $1 LIMIT 1",
    [wallet.toLowerCase()],
  ).catch(() => ({ rowCount: 0 }));
  return (result.rowCount ?? 0) > 0;
}

export type ReferrerInfo = { wallet: string; username: string | null; code: string | null; status: string };

/** Who referred this wallet, if anyone. */
export async function referrerOf(wallet: string): Promise<ReferrerInfo | null> {
  const result = await database.query<{ referrer_wallet: string; status: string; username: string | null; code: string | null }>(
    `SELECT a.referrer_wallet, a.status, p.username, c.code
       FROM referral_attributions a
       LEFT JOIN wallet_profiles p ON p.wallet = lower(a.referrer_wallet)
       LEFT JOIN referral_personal_codes c ON c.owner_wallet = lower(a.referrer_wallet)
      WHERE a.invited_wallet = $1`,
    [wallet.toLowerCase()],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { wallet: row.referrer_wallet.toLowerCase(), username: row.username, code: row.code, status: row.status };
}

export class ReferralError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/**
 * Records who referred a wallet, once. Used by a referral link, by the setup page and by the box on the Referrals
 * page. The same rules apply to all three: a real code, not your own, team wallets on neither side, set only once,
 * and only before your first prediction and within 7 days of setting up.
 */
export async function attributeReferral(input: { invited: string; code: string; ipHash: string | null }):
  Promise<{ status: string; created: boolean; reviewFlagged: boolean }> {
  const invited = input.invited.toLowerCase();
  const resolved = await resolveReferralCode(input.code);
  if (!resolved) throw new ReferralError(404, "No one has that referral code. Check the spelling.");
  const referrer = resolved.ownerWallet;
  if (invited === referrer) throw new ReferralError(400, "That's your own code. You can't refer yourself.");
  if (referralExclusion(referrer)) throw new ReferralError(400, "This referral code is not active.");
  if (referralExclusion(invited)) throw new ReferralError(400, "Team wallets can't be counted as referrals.");

  const existing = await database.query<{ referrer_wallet: string; status: string }>(
    "SELECT referrer_wallet, status FROM referral_attributions WHERE invited_wallet = $1", [invited],
  );
  if (existing.rows[0]) {
    if (existing.rows[0].referrer_wallet.toLowerCase() !== referrer) throw new ReferralError(409, "Already referred: who referred you is already set, and it can't be changed.");
    return { status: existing.rows[0].status, created: false, reviewFlagged: existing.rows[0].status === "FLAGGED" };
  }

  const profile = await database.query<{ created_at: Date }>("SELECT created_at FROM wallet_profiles WHERE wallet = $1", [invited]);
  const window = referrerWindow({ joinedAt: profile.rows[0]?.created_at ?? null, hasPredicted: await hasPredicted(invited) });
  if (!window.open) throw new ReferralError(409, window.reason);

  const sharedIp = input.ipHash ? await database.query(
    "SELECT 1 FROM referral_attributions WHERE ip_fingerprint = $1 AND invited_wallet <> $2 LIMIT 1",
    [input.ipHash, invited],
  ) : { rowCount: 0 };
  const flagged = Boolean(sharedIp.rowCount);
  const inserted = await database.query(
    `INSERT INTO referral_attributions (invited_wallet, referrer_wallet, referral_code, ip_fingerprint, ip_shared_flag)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (invited_wallet) DO NOTHING`,
    [invited, referrer, resolved.linkCode, input.ipHash, flagged],
  );
  if ((inserted.rowCount ?? 0) === 0) throw new ReferralError(409, "Already referred: who referred you is already set, and it can't be changed.");
  return { status: "PENDING_PREDICTION", created: true, reviewFlagged: flagged };
}

/** Saves a new profile. The unique keys settle a race: the second wallet to claim a name gets a clear error. */
export async function createProfile(input: { wallet: string; username: string; referralCode: string | null; adultConfirmed: boolean }): Promise<void> {
  const wallet = input.wallet.toLowerCase();
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO wallet_profiles (wallet, username, username_key, adult_confirmed_at)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN NOW() END)`,
      [wallet, input.username, usernameKey(input.username), input.adultConfirmed],
    );
    if (input.referralCode) {
      await client.query("INSERT INTO referral_personal_codes (code, owner_wallet) VALUES ($1, $2)", [input.referralCode, wallet]);
      await client.query(
        `INSERT INTO referral_codes (code, owner_wallet) VALUES ($1, $2) ON CONFLICT (owner_wallet) DO NOTHING`,
        [createReferralCodeValue(), wallet],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Adds a personal code to a wallet that already has a username (one set before it could take part in referrals). */
export async function addPersonalCode(wallet: string, code: string): Promise<void> {
  await database.query("INSERT INTO referral_personal_codes (code, owner_wallet) VALUES ($1, $2)", [code, wallet.toLowerCase()]);
  await ensureLinkCode(wallet);
}

export async function changeUsername(wallet: string, username: string): Promise<void> {
  await database.query(
    "UPDATE wallet_profiles SET username = $2, username_key = $3, username_changed_at = NOW() WHERE wallet = $1",
    [wallet.toLowerCase(), username, usernameKey(username)],
  );
}

/** Postgres unique violation, and which key it was on. */
export function uniqueViolation(error: unknown): "username" | "code" | "wallet" | null {
  const pgError = error as { code?: string; constraint?: string };
  if (pgError?.code !== "23505") return null;
  const name = pgError.constraint ?? "";
  if (name === "wallet_profiles_username_key_key") return "username";
  if (name === "referral_personal_codes_pkey") return "code";
  return "wallet";
}
