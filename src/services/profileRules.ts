/**
 * Usernames and personal referral codes (owner, 21 Dec 2026). Pure rules, no database: the routes and the site use
 * the same limits.
 *
 * - Username: 3 to 15 letters, numbers or underscores. Unique, capitals ignored. Can change once every 30 days.
 * - Referral code: 5 to 8 letters or numbers. Unique, capitals ignored. Fixed once set.
 * - Team-like names are blocked for both, so nobody can pose as Asset Oracle on a leaderboard.
 * - Who referred you: set once, and only before the wallet's first prediction and within 7 days of setting up.
 */

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 15;
export const CODE_MIN = 5;
export const CODE_MAX = 8;
export const USERNAME_CHANGE_DAYS = 30;
export const REFERRER_WINDOW_DAYS = 7;

const DAY_MS = 86_400_000;
const USERNAME_RE = /^[A-Za-z0-9_]+$/;
const CODE_RE = /^[A-Za-z0-9]+$/;

/** Blocked anywhere inside a name (underscores ignored): "the_admin", "AssetOracleNews", "official1". */
const RESERVED_PARTS = [
  "assetoracle", "admin", "support", "official", "moderator", "ambassador", "validator", "helpdesk", "customercare",
  "owllet", "anthropic", "claude",
];
/** Blocked as the whole name (underscores ignored). Short words that are fine inside longer names. */
const RESERVED_WHOLE = new Set([
  "asset", "oracle", "ao", "aoteam", "team", "staff", "owner", "founder", "ceo", "mod", "mods", "help", "system",
  "root", "null", "undefined", "anonymous", "everyone", "here", "you", "me", "dreazy", "dreazyempire", "treasury",
  "security", "verify", "markets", "referrals", "settings", "portfolio",
]);

export type RuleResult = { ok: true; value: string } | { ok: false; error: string };

function folded(value: string): string {
  return value.toLowerCase().replace(/_/g, "");
}

/** True for team-like names, compared with capitals and underscores ignored. */
export function isReservedName(value: string): boolean {
  const name = folded(value);
  if (RESERVED_WHOLE.has(name)) return true;
  return RESERVED_PARTS.some((part) => name.includes(part));
}

/** Checks a username. The value keeps the capitals the person typed, for display. The owner wallet may use team names. */
export function checkUsername(raw: unknown, options: { allowReserved?: boolean } = {}): RuleResult {
  if (typeof raw !== "string") return { ok: false, error: "Enter a username." };
  const value = raw.trim();
  if (!value) return { ok: false, error: "Enter a username." };
  if (value.length < USERNAME_MIN || value.length > USERNAME_MAX) {
    return { ok: false, error: `Usernames are ${USERNAME_MIN} to ${USERNAME_MAX} characters.` };
  }
  if (!USERNAME_RE.test(value)) return { ok: false, error: "Use letters, numbers and underscores only, with no spaces." };
  if (/^_|_$/.test(value) || value.includes("__")) return { ok: false, error: "Underscores can't come first, last or twice in a row." };
  if (/^0x/i.test(value)) return { ok: false, error: "Usernames can't start with 0x, so they never look like a wallet." };
  if (!options.allowReserved && isReservedName(value)) return { ok: false, error: "That name is kept for the Asset Oracle team. Pick another." };
  return { ok: true, value };
}

/** Checks a personal referral code. The value is stored in capitals; capitals never matter when someone types it. */
export function checkReferralCode(raw: unknown): RuleResult {
  if (typeof raw !== "string") return { ok: false, error: "Enter a referral code." };
  const value = raw.trim();
  if (!value) return { ok: false, error: "Enter a referral code." };
  if (value.length < CODE_MIN || value.length > CODE_MAX) {
    return { ok: false, error: `Referral codes are ${CODE_MIN} to ${CODE_MAX} letters or numbers.` };
  }
  if (!CODE_RE.test(value)) return { ok: false, error: "Use letters and numbers only, with no spaces or symbols." };
  if (isReservedName(value)) return { ok: false, error: "That code is kept for the Asset Oracle team. Pick another." };
  return { ok: true, value: value.toUpperCase() };
}

/** Lower-case key used for uniqueness, so "Chidi" and "chidi" are the same username. */
export function usernameKey(username: string): string {
  return username.trim().toLowerCase();
}

/** When the username can next be changed, or null when it can be changed now. */
export function nextUsernameChange(lastChangedAt: Date | string | null | undefined, now = Date.now()): Date | null {
  if (!lastChangedAt) return null;
  const last = new Date(lastChangedAt).getTime();
  if (!Number.isFinite(last)) return null;
  const next = last + USERNAME_CHANGE_DAYS * DAY_MS;
  return next > now ? new Date(next) : null;
}

/** Until when a wallet may still add who referred it (7 days after setting up its profile). */
export function referrerDeadline(joinedAt: Date | string | null | undefined, now = Date.now()): Date {
  const joined = joinedAt ? new Date(joinedAt).getTime() : now;
  return new Date((Number.isFinite(joined) ? joined : now) + REFERRER_WINDOW_DAYS * DAY_MS);
}

/**
 * Whether a wallet may still add who referred it. Closed once it has predicted (a referral earns its points when the
 * invited wallet's first prediction settles, so adding one afterwards would pay for a prediction already made) and
 * 7 days after setting up.
 */
export function referrerWindow(input: { joinedAt: Date | string | null | undefined; hasPredicted: boolean; now?: number }):
  { open: true; until: Date } | { open: false; reason: string } {
  const now = input.now ?? Date.now();
  if (input.hasPredicted) return { open: false, reason: "Adding who referred you closes once you've made your first prediction." };
  const until = referrerDeadline(input.joinedAt, now);
  if (until.getTime() <= now) return { open: false, reason: `Adding who referred you closes ${REFERRER_WINDOW_DAYS} days after you join.` };
  return { open: true, until };
}
