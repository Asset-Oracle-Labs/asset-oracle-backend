import { encodeAbiParameters, keccak256, concat, type Hex } from "viem";

/**
 * Creator, ambassador and affiliate rewards (agreed by the founder on 21 Dec 2026). Pure rules only; the database and
 * chain side is in rewardsProgramme.ts. Only the trading fee on stakes is ever shared, never the settlement fee, the
 * position exchange fee or the Quick Rounds fee. Real USDT shares are paid only on mainnet, from the rewards pot
 * (contracts/contracts/AssetOracleRewardsPot.sol), which Markets V7 credits with 40% of each released trading fee.
 */

export const BPS = 10_000;
/** The share of each released trading fee that Markets V7 sends to the rewards pot (the most any referrer earns). */
export const POT_SHARE_BPS = 4_000;

export type Level = "BRONZE" | "SILVER" | "GOLD";
/** Real users brought in a month → the level, and its share of referrals' trading fees. Highest first. */
export const LEVELS: ReadonlyArray<{ level: Level; minRealUsers: number; shareBps: number }> = [
  { level: "GOLD", minRealUsers: 100, shareBps: 4_000 },
  { level: "SILVER", minRealUsers: 40, shareBps: 3_000 },
  { level: "BRONZE", minRealUsers: 15, shareBps: 2_000 },
];
export const MONTHLY_TARGET = 15;
export const MISSED_MONTHS_TO_DROP = 2;
export const TRIAL_DAYS = 30;
export const TRIAL_TARGET = 10;
export const REAPPLY_DAYS = 30;

/** A referral is a real user after this many predictions on at least this many different days (Lagos time). */
export const REAL_USER_PREDICTIONS = 3;
export const REAL_USER_DAYS = 3;
/** Referral points are held this long after the referral becomes a real user; a flag in that time cancels them. */
export const HOLD_DAYS = 14;
export const QUIET_DAYS = 7;

export const REFERRAL_POINTS = 20;
export const TENTH_PREDICTION_POINTS = 10;
export const JOIN_BONUS_POINTS = 50;
export const CONTENT_POINTS_MAX = 100;

export const AFFILIATE_SHARE_BPS = 1_000;
export const AFFILIATE_MONTHS = 6;

const DAY_MS = 86_400_000;
const LAGOS_OFFSET_MS = 3_600_000; // Africa/Lagos is UTC+1 all year (no daylight saving).

export function levelShareBps(level: string | null | undefined): number {
  return LEVELS.find((row) => row.level === level)?.shareBps ?? 0;
}

/** The level earned by a month's real users, or null below the Bronze target. */
export function levelFor(realUsers: number): Level | null {
  return LEVELS.find((row) => realUsers >= row.minRealUsers)?.level ?? null;
}

/** "2026-12" for a moment, Lagos time. */
export function lagosMonth(at: Date | number): string {
  return new Date(new Date(at).getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 7);
}

export function lagosDayOf(at: Date | number): string {
  return new Date(new Date(at).getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** The month before "2026-12" is "2026-11". */
export function previousMonth(month: string): string {
  const [year, m] = month.split("-").map(Number);
  return m === 1 ? `${year - 1}-12` : `${year}-${String(m - 1).padStart(2, "0")}`;
}

/** The start of a Lagos month as a UTC moment. */
export function monthStart(month: string): Date {
  return new Date(Date.parse(`${month}-01T00:00:00Z`) - LAGOS_OFFSET_MS);
}

/** The start (Monday 00:00 Lagos time) of the week holding `at`. Its Unix seconds are the week's id on the pot. */
export function weekStart(at: Date | number): Date {
  const lagos = new Date(new Date(at).getTime() + LAGOS_OFFSET_MS);
  const day = lagos.getUTCDay(); // 0 = Sunday
  const sinceMonday = (day + 6) % 7;
  const midnight = Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate());
  return new Date(midnight - sinceMonday * DAY_MS - LAGOS_OFFSET_MS);
}

export function weekIdOf(start: Date): bigint {
  return BigInt(Math.floor(start.getTime() / 1000));
}

/**
 * When a referral became a real user: the first stake (after it was referred) at which it has made at least
 * REAL_USER_PREDICTIONS predictions on at least REAL_USER_DAYS different Lagos days. Null if not yet.
 */
export function realUserAt(stakes: ReadonlyArray<Date | string | number>, referredAt: Date | string | number): Date | null {
  const from = new Date(referredAt).getTime();
  const times = stakes.map((at) => new Date(at).getTime()).filter((t) => t >= from).sort((a, b) => a - b);
  const days = new Set<string>();
  for (let i = 0; i < times.length; i++) {
    days.add(lagosDayOf(times[i]));
    if (i + 1 >= REAL_USER_PREDICTIONS && days.size >= REAL_USER_DAYS) return new Date(times[i]);
  }
  return null;
}

/** The moment of the 10th prediction after the referral, or null. */
export function tenthPredictionAt(stakes: ReadonlyArray<Date | string | number>, referredAt: Date | string | number): Date | null {
  const from = new Date(referredAt).getTime();
  const times = stakes.map((at) => new Date(at).getTime()).filter((t) => t >= from).sort((a, b) => a - b);
  return times.length >= 10 ? new Date(times[9]) : null;
}

export type ReferralState = "flagged" | "waiting" | "active" | "quiet";

/** What the ambassador's referrals list shows for one person. */
export function referralState(input: { flagged: boolean; realAt: Date | null; lastStakeAt: Date | null; now: number }): ReferralState {
  if (input.flagged) return "flagged";
  if (!input.realAt) return "waiting";
  if (!input.lastStakeAt || input.now - input.lastStakeAt.getTime() >= QUIET_DAYS * DAY_MS) return "quiet";
  return "active";
}

/** True once a real referral's points are out of the 14-day hold. */
export function pointsReleased(realAt: Date | null, now: number): boolean {
  return realAt !== null && now - realAt.getTime() >= HOLD_DAYS * DAY_MS;
}

/** The end of the 30-day trial that starts on approval. */
export function trialEndsAt(approvedAt: Date): Date {
  return new Date(approvedAt.getTime() + TRIAL_DAYS * DAY_MS);
}

/** When a declined applicant may apply again. */
export function reapplyAt(declinedAt: Date): Date {
  return new Date(declinedAt.getTime() + REAPPLY_DAYS * DAY_MS);
}

export type MonthResult = { level: Level; missedMonths: number; dropped: boolean };

/**
 * The level an ambassador holds during a month, from the real users they brought the month before. Missing the
 * Bronze target once keeps them at Bronze for the month as a warning; two misses in a row ends their place.
 */
export function evaluateMonth(previousMonthRealUsers: number, missedMonthsSoFar: number): MonthResult {
  const level = levelFor(previousMonthRealUsers);
  if (level) return { level, missedMonths: 0, dropped: false };
  const missedMonths = missedMonthsSoFar + 1;
  return { level: "BRONZE", missedMonths, dropped: missedMonths >= MISSED_MONTHS_TO_DROP };
}

/** The affiliate's 10% window for one referral: from the later of becoming real and the mainnet launch, 6 months. */
export function affiliateWindow(realAt: Date | null, launchAt: Date | null): { from: Date; until: Date } | null {
  if (!realAt || !launchAt) return null;
  const from = realAt > launchAt ? realAt : launchAt;
  const until = new Date(from);
  until.setUTCMonth(until.getUTCMonth() + AFFILIATE_MONTHS);
  return { from, until };
}

/**
 * The share of one stake's trading fee that its referrer earns, in basis points, and as whom. A stake counts only
 * once the referral is a real, unflagged user. An ambassador's level share replaces the affiliate share, never both.
 */
export function shareForStake(input: {
  stakeAt: Date; realAt: Date | null; flagged: boolean;
  ambassadorLevel: string | null; affiliateLaunchAt: Date | null;
}): { bps: number; role: "AMBASSADOR" | "AFFILIATE" } | null {
  if (input.flagged || !input.realAt || input.stakeAt < input.realAt) return null;
  const levelBps = levelShareBps(input.ambassadorLevel);
  if (levelBps > 0) return { bps: levelBps, role: "AMBASSADOR" };
  const window = affiliateWindow(input.realAt, input.affiliateLaunchAt);
  if (window && input.stakeAt >= window.from && input.stakeAt < window.until) return { bps: AFFILIATE_SHARE_BPS, role: "AFFILIATE" };
  return null;
}

/** The trading fee Markets charged on a stake, rounded up as the contract does. */
export function tradingFeeOf(stake: bigint, feeBps: number): bigint {
  return (stake * BigInt(feeBps) + BigInt(BPS - 1)) / BigInt(BPS);
}

export function shareOf(fee: bigint, bps: number): bigint {
  return (fee * BigInt(bps)) / BigInt(BPS);
}

/** What Markets V7 credited to the pot when a market's trading fees (`released`) were released. */
export function potShareOf(released: bigint): bigint {
  return (released * BigInt(POT_SHARE_BPS)) / BigInt(BPS);
}

// ----- Merkle tree, matching OpenZeppelin MerkleProof (sorted pairs) and the pot's leaf format -----

export function rewardLeaf(weekId: bigint, account: string, amount: bigint): Hex {
  return keccak256(keccak256(encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "uint256" }],
    [weekId, account as `0x${string}`, amount],
  )));
}

function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

/** Root and one proof per entry (same order as given). Entries must not be empty. */
export function buildRewardTree(weekId: bigint, entries: ReadonlyArray<{ wallet: string; amount: bigint }>): { root: Hex; proofs: Hex[][] } {
  if (entries.length === 0) throw new Error("A week needs at least one earner.");
  const layers: Hex[][] = [entries.map((entry) => rewardLeaf(weekId, entry.wallet, entry.amount))];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i]);
    layers.push(next);
  }
  const proofs = entries.map((_, index) => {
    const proof: Hex[] = [];
    let i = index;
    for (let level = 0; level < layers.length - 1; level++) {
      const sibling = i ^ 1;
      if (sibling < layers[level].length) proof.push(layers[level][sibling]);
      i = Math.floor(i / 2);
    }
    return proof;
  });
  return { root: layers[layers.length - 1][0], proofs };
}

/** Same check as OpenZeppelin's MerkleProof.verify. */
export function verifyRewardProof(root: Hex, leaf: Hex, proof: ReadonlyArray<Hex>): boolean {
  let hash = leaf;
  for (const sibling of proof) hash = hashPair(hash, sibling);
  return hash === root;
}

// ----- Application answers -----

export const APPLICATION_QUESTIONS = [
  { id: "fullName", label: "Full name", kind: "text", required: true, max: 80 },
  { id: "email", label: "Email address", kind: "email", required: true, max: 120 },
  { id: "telegram", label: "Telegram username", kind: "text", required: true, max: 40 },
  { id: "x", label: "X (Twitter) handle", kind: "text", required: true, max: 40 },
  { id: "country", label: "Country you live in", kind: "text", required: true, max: 60 },
  { id: "usedFor", label: "How long have you used Asset Oracle?", kind: "choice", required: true,
    options: ["I haven't yet", "Less than a month", "1 to 3 months", "More than 3 months"] },
  { id: "platforms", label: "Which platforms do you post on?", kind: "multi", required: true,
    options: ["X", "Telegram", "YouTube", "TikTok", "Instagram", "Facebook", "Other"] },
  { id: "reach", label: "Roughly how many followers or members do you reach in total?", kind: "choice", required: true,
    options: ["Under 500", "500 to 2,000", "2,000 to 10,000", "Over 10,000"] },
  { id: "bestPosts", label: "Links to two or three of your best posts or videos", kind: "long", required: true, max: 600 },
  { id: "focus", label: "Which would you rather do?", kind: "choice", required: true, options: ["Bring new users", "Make content", "Both"] },
  { id: "why", label: "Why do you want to be an Asset Oracle ambassador?", kind: "long", required: true, max: 1000 },
  { id: "firstUsers", label: "How would you get your first 10 real users?", kind: "long", required: true, max: 1000 },
  { id: "other", label: "Anything else we should know?", kind: "long", required: false, max: 1000 },
  { id: "adult", label: "I am 18 or older, and prediction markets are allowed where I live.", kind: "confirm", required: true },
  { id: "rules", label: "I have read the ambassador rules: no promises of profit, no fake accounts, no spam.", kind: "confirm", required: true },
] as const;

export type ApplicationAnswers = Record<string, string | string[] | boolean>;

/** Checks and tidies an application. Returns the clean answers or the first problem, in words for the form. */
export function cleanApplication(raw: unknown): { answers: ApplicationAnswers } | { error: string } {
  if (!raw || typeof raw !== "object") return { error: "Answer the questions first." };
  const input = raw as Record<string, unknown>;
  const answers: ApplicationAnswers = {};
  for (const q of APPLICATION_QUESTIONS) {
    const value = input[q.id];
    if (q.kind === "confirm") {
      if (value !== true) return { error: `Please confirm: ${q.label}` };
      answers[q.id] = true;
      continue;
    }
    if (q.kind === "multi") {
      const list = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && (q.options as readonly string[]).includes(v)) : [];
      if (q.required && list.length === 0) return { error: `Answer: ${q.label}` };
      answers[q.id] = [...new Set(list)];
      continue;
    }
    if (q.kind === "choice") {
      if (typeof value !== "string" || !(q.options as readonly string[]).includes(value)) return { error: `Answer: ${q.label}` };
      answers[q.id] = value;
      continue;
    }
    const text = typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, q.max) : "";
    if (q.required && text.length === 0) return { error: `Answer: ${q.label}` };
    if (q.kind === "email" && text && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { error: "Enter a valid email address." };
    answers[q.id] = text;
  }
  return { answers };
}

/** Content submissions: an https link and a short note. */
export function cleanContentSubmission(rawUrl: unknown, rawNote: unknown): { url: string; note: string } | { error: string } {
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { error: "Paste the link to your post or video." }; }
  if (parsed.protocol !== "https:" || url.length > 400) return { error: "Paste the https link to your post or video." };
  const note = typeof rawNote === "string" ? rawNote.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  return { url: parsed.toString(), note };
}
