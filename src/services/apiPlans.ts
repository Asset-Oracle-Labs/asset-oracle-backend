import { NETWORK, type NetworkName } from "../config/network.js";

/**
 * Developer API plans. A plan belongs to a wallet and covers all of that wallet's keys. Paid plans are bought in the
 * network's stablecoin (USDT on mainnet), sent from the developer's own wallet to the Treasury, and checked on-chain
 * before the plan is switched on. Each payment buys whole 30-day periods; paying again extends the current period.
 *
 * Mainnet sells four self-serve plans (Free, Starter, Builder, Pro); Enterprise is arranged by contact, from
 * ENTERPRISE_FROM_MONTHLY a month. The free plan
 * gets live data except crowd odds (1 hour behind) and Verified African Indicators (24 hours behind), and 7 days of
 * history. Testnet has no paid plans, so its free plan keeps full access and the larger testnet limits.
 *
 * Pure helpers only: no database or RPC access here.
 */
export type ApiPlanName = "free" | "starter" | "builder" | "pro";
export type PaidPlanName = Exclude<ApiPlanName, "free">;

export type ApiPlan = {
  name: ApiPlanName;
  label: string;
  /** Price per 30 days in whole stablecoin units (1 = 1 USDT). 0 for free. */
  monthlyPrice: number;
  dailyLimit: number;
  perMinute: number;
  maxKeysPerWallet: number;
};

/** What a plan can see. null history = no limit. Delays are applied to crowd odds and indicators only. */
export type PlanAccess = { historyDays: number | null; oddsDelayMinutes: number; indicatorDelayHours: number };

const MAINNET_PLANS: Readonly<Record<ApiPlanName, ApiPlan>> = {
  free: { name: "free", label: "Free", monthlyPrice: 0, dailyLimit: 1_000, perMinute: 30, maxKeysPerWallet: 3 },
  starter: { name: "starter", label: "Starter", monthlyPrice: 15, dailyLimit: 10_000, perMinute: 120, maxKeysPerWallet: 5 },
  builder: { name: "builder", label: "Builder", monthlyPrice: 49, dailyLimit: 50_000, perMinute: 300, maxKeysPerWallet: 10 },
  pro: { name: "pro", label: "Pro", monthlyPrice: 249, dailyLimit: 250_000, perMinute: 1_200, maxKeysPerWallet: 25 },
};

/** Testnet: nothing is sold, so the free plan keeps the roomier limits it always had. */
const TESTNET_PLANS: Readonly<Record<ApiPlanName, ApiPlan>> = {
  ...MAINNET_PLANS,
  free: { name: "free", label: "Free", monthlyPrice: 0, dailyLimit: 5_000, perMinute: 60, maxKeysPerWallet: 5 },
};

const MAINNET_ACCESS: Readonly<Record<ApiPlanName, PlanAccess>> = {
  free: { historyDays: 7, oddsDelayMinutes: 60, indicatorDelayHours: 24 },
  starter: { historyDays: 90, oddsDelayMinutes: 0, indicatorDelayHours: 0 },
  builder: { historyDays: null, oddsDelayMinutes: 0, indicatorDelayHours: 0 },
  pro: { historyDays: null, oddsDelayMinutes: 0, indicatorDelayHours: 0 },
};
const FULL_ACCESS: PlanAccess = { historyDays: null, oddsDelayMinutes: 0, indicatorDelayHours: 0 };

export function plansFor(network: NetworkName): Readonly<Record<ApiPlanName, ApiPlan>> {
  return network === "mainnet" ? MAINNET_PLANS : TESTNET_PLANS;
}

/** This deployment's plans. */
export const API_PLANS: Readonly<Record<ApiPlanName, ApiPlan>> = plansFor(NETWORK.name);

/** What a plan may see on a network. Testnet: everything, live. */
export function planAccess(plan: ApiPlanName, network: NetworkName = NETWORK.name): PlanAccess {
  return network === "mainnet" ? MAINNET_ACCESS[plan] ?? MAINNET_ACCESS.free : FULL_ACCESS;
}

/** Enterprise (republish rights, bulk history, custom feeds) starts at this many tokens a month (owner, 16 Dec 2026). */
export const ENTERPRISE_FROM_MONTHLY = 499;

export const PAID_PLAN_NAMES = ["starter", "builder", "pro"] as const;
export const ALLOWED_MONTHS = [1, 3, 6, 12] as const;
export const PERIOD_MS = 30 * 24 * 3_600_000;
/** A year (12 periods) costs 10 periods: two months free. */
export const YEARLY_PAID_MONTHS = 10;
/** Plans the launch offer applies to. */
export const LAUNCH_OFFER_PLANS: readonly PaidPlanName[] = ["starter", "builder"];

export function isPaidPlan(value: unknown): value is PaidPlanName {
  return value === "starter" || value === "builder" || value === "pro";
}

export function planOrFree(name: unknown, plans: Readonly<Record<ApiPlanName, ApiPlan>> = API_PLANS): ApiPlan {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(plans, name) ? plans[name as ApiPlanName] : plans.free;
}

export type LaunchOffer = { percent: number; until: number };

/**
 * The launch offer, from API_LAUNCH_DISCOUNT_PERCENT (1 to 90) and API_LAUNCH_DISCOUNT_UNTIL (an ISO date). Off unless
 * both are set and valid. Starter and Builder bought while it runs (any length) get the discount.
 */
export function launchOffer(env: NodeJS.ProcessEnv = process.env): LaunchOffer | null {
  const percent = Math.trunc(Number(env.API_LAUNCH_DISCOUNT_PERCENT?.trim()));
  const until = Date.parse(env.API_LAUNCH_DISCOUNT_UNTIL?.trim() ?? "");
  if (!Number.isFinite(percent) || percent < 1 || percent > 90 || !Number.isFinite(until)) return null;
  return { percent, until };
}

function checkMonths(months: number) {
  if (!(ALLOWED_MONTHS as readonly number[]).includes(months)) throw new Error("Choose 1, 3, 6 or 12 months.");
}

/** Periods charged for a length: 12 months are charged as 10. */
export function chargedPeriods(months: number): number {
  checkMonths(months);
  return months === 12 ? YEARLY_PAID_MONTHS : months;
}

/** The price in hundredths of a token (cents), after the yearly saving and any launch offer running at `at`. */
export function priceCents(plan: PaidPlanName, months: number, at: number, plans = API_PLANS, offer: LaunchOffer | null = null): number {
  const base = plans[plan].monthlyPrice * 100 * chargedPeriods(months);
  const discounted = offer && at <= offer.until && LAUNCH_OFFER_PLANS.includes(plan) ? Math.round(base * (100 - offer.percent) / 100) : base;
  return discounted;
}

/** The exact amount to send, in the token's smallest unit. */
export function priceAtomic(plan: PaidPlanName, months: number, decimals: number, at = Date.now(), plans = API_PLANS, offer: LaunchOffer | null = launchOffer()): bigint {
  if (!Number.isInteger(decimals) || decimals < 2 || decimals > 36) throw new Error("Invalid token decimals.");
  return BigInt(priceCents(plan, months, at, plans, offer)) * 10n ** BigInt(decimals - 2);
}

/** Pure: "7.5" from 750 cents, "15" from 1500. */
export function formatCents(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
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

/** Pure: the earliest date a plan may read, given a requested start. */
export function clampFrom(requested: Date, access: PlanAccess, now: number): Date {
  if (access.historyDays === null) return requested;
  const earliest = now - access.historyDays * 86_400_000;
  return requested.getTime() < earliest ? new Date(earliest) : requested;
}
