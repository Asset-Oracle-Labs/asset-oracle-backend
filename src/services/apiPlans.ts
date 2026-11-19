/**
 * Developer API plans. A plan belongs to a wallet and covers all of that wallet's keys. Paid plans are bought in the
 * network's stablecoin (USDT on mainnet), sent from the developer's own wallet to the Treasury, and checked on-chain
 * before the plan is switched on. Each payment buys whole 30-day periods; paying again extends the current period.
 *
 * Pure helpers only: no network or database access here.
 */
export type ApiPlanName = "free" | "builder" | "pro";

export type ApiPlan = {
  name: ApiPlanName;
  label: string;
  /** Price per 30 days in whole stablecoin units (1 = 1 USDT). 0 for free. */
  monthlyPrice: number;
  dailyLimit: number;
  perMinute: number;
  maxKeysPerWallet: number;
};

export const API_PLANS: Readonly<Record<ApiPlanName, ApiPlan>> = {
  free: { name: "free", label: "Free", monthlyPrice: 0, dailyLimit: 5_000, perMinute: 60, maxKeysPerWallet: 5 },
  builder: { name: "builder", label: "Builder", monthlyPrice: 19, dailyLimit: 25_000, perMinute: 300, maxKeysPerWallet: 10 },
  pro: { name: "pro", label: "Pro", monthlyPrice: 79, dailyLimit: 250_000, perMinute: 1_200, maxKeysPerWallet: 25 },
};

export const PAID_PLAN_NAMES = ["builder", "pro"] as const;
export const ALLOWED_MONTHS = [1, 3, 6, 12] as const;
export const PERIOD_MS = 30 * 24 * 3_600_000;

export function isPaidPlan(value: unknown): value is "builder" | "pro" {
  return value === "builder" || value === "pro";
}

export function planOrFree(name: unknown): ApiPlan {
  return typeof name === "string" && name in API_PLANS ? API_PLANS[name as ApiPlanName] : API_PLANS.free;
}

/** The exact amount to send, in the token's smallest unit: price x months x 10^decimals. */
export function priceAtomic(plan: "builder" | "pro", months: number, decimals: number): bigint {
  if (!(ALLOWED_MONTHS as readonly number[]).includes(months)) throw new Error("Choose 1, 3, 6 or 12 months.");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Invalid token decimals.");
  return BigInt(API_PLANS[plan].monthlyPrice * months) * 10n ** BigInt(decimals);
}

/**
 * When a newly bought plan ends. Buying the same plan while it is active adds to its end; buying a different plan
 * starts now (an upgrade does not carry the old plan's remaining days, which the developer is told before paying).
 */
export function newExpiry(input: { now: number; months: number; plan: ApiPlanName; current: { plan: ApiPlanName; expiresAt: number } | null }): number {
  const sameActive = input.current && input.current.plan === input.plan && input.current.expiresAt > input.now;
  const start = sameActive ? input.current!.expiresAt : input.now;
  return start + input.months * PERIOD_MS;
}
