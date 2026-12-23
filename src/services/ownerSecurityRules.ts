/**
 * Pure rules for the owner's Security page (ownerSecurity.ts reads the chains; this file decides what the readings
 * mean). No chain, database or network access, so every rule is unit-tested.
 */

import type { AuditInfo, Finding, KeyHolder, SignOffStep } from "./securityFindings.js";

/** The contracts the page knows by name, in the order it lists them. Quick Rounds contracts are added per asset. */
export const CONTRACT_LABELS: Readonly<Record<string, string>> = {
  rewardsPot: "Rewards pot",
  verify: "Verify",
  marketManager: "Markets",
  positionExchange: "Position exchange",
  parlay: "Parlay",
  agentAllowance: "Agent Allowance",
  results: "Results",
};

/** Contracts of the next release that only exist once it is deployed (no older version on any chain). */
export const NEW_RELEASE_ONLY = ["agentAllowance", "rewardsPot"] as const;

/** Contracts whose agent gateway must be the Agent Allowance once it is deployed (AUD-M3). */
export function needsAgentGateway(contractKey: string): boolean {
  return contractKey === "marketManager" || contractKey === "positionExchange" || contractKey === "parlay" || contractKey.startsWith("quickRounds");
}

/** Assets whose one-minute close two thin venues can move (AUD-M5). */
export const THIN_QUICK_ASSETS: ReadonlySet<string> = new Set(["GOLD", "BNB"]);

export const DISPUTE_TARGET_MS = 48 * 3_600_000;
export const DISPUTE_TIMEOUT_MS = 7 * 24 * 3_600_000;
export const POT_CANCEL_WINDOW_MS = 24 * 3_600_000;
/** Quick Rounds records a price every 5 minutes; rounds refund when a needed price is 30 minutes late. */
const PRICE_LATE_MS = 15 * 60_000;
const PRICE_REFUND_MS = 30 * 60_000;
/** After this long without a price, the next one is recorded without the move check (QuickRoundsV2.RESTART_GAP). */
const PRICE_RESTART_MS = 60 * 60_000;

export type ContractState = {
  key: string;
  name: string;
  address: string;
  /** False when nothing is deployed at the configured address. */
  hasCode: boolean;
  owner: string | null;
  /** True when the owner address holds code (a multisig or timelock), false for a single key, null if unknown. */
  ownerIsContract: boolean | null;
  pendingOwner: string | null;
  /** null: the contract has no pause switch (or it couldn't be read). */
  paused: boolean | null;
  /** null: this contract has no agent gateway (older version). "" : the gateway is not set yet. */
  agentGateway: string | null;
  /** The chain's Agent Allowance, when one is configured; null when the gateway isn't expected yet. */
  expectedGateway: string | null;
};

export type PendingChange = {
  contract: string;
  kind: "VALIDATOR" | "OPERATOR" | "OWNERSHIP";
  detail: string;
  current: string | null;
  next: string;
  /** When it can take effect; null for ownership, which waits for acceptOwnership. */
  effectiveAt: string | null;
  planned: boolean;
};

export type Dispute = { questionId: string; marketId: string; filedAt: string; targetAt: string; timeoutAt: string; votes: number };

export type QuickPrice = {
  asset: string;
  address: string;
  thinPair: boolean;
  /** USD, 8 decimals on-chain, shown as text. null when the contract has none yet or is an older version. */
  lastPrice: string | null;
  lastRecordedAt: string | null;
  paused: boolean | null;
  alerts: string[];
};

export type RewardsWeek = {
  weekId: string;
  total: string;
  postedAt: string;
  cancellableUntil: string;
  cancelled: boolean;
  /** Does the posted root equal the one the backend calculated? null when the backend has no record of the week. */
  rootMatches: boolean | null;
};

export type ChainSecurity = {
  key: string;
  chainId: number;
  name: string;
  explorerUrl: string;
  readOk: boolean;
  readError: string | null;
  /** True once the chain lists an Agent Allowance with code: the next release is live there. */
  newReleaseDeployed: boolean;
  /** Next-release contracts this chain doesn't list yet (shown as "not deployed yet", never as sample values). */
  notDeployed: string[];
  contracts: ContractState[];
  pending: PendingChange[];
  disputes: Dispute[];
  /** "ok": the latest questions were checked; "unsupported": the Verify contract here is an older version. */
  disputeCheck: "ok" | "unsupported" | "failed" | "none";
  questionsChecked: number;
  quickRounds: QuickPrice[];
  rewardsWeeks: RewardsWeek[];
};

export type SecurityReport = {
  network: string;
  checkedAt: string;
  /** Only the site's preview sets this; the backend never sends sample data. */
  sample?: boolean;
  findingsSource: "env" | "file" | "none";
  findingsError: string | null;
  audit: AuditInfo | null;
  findings: Finding[];
  keyHolders: KeyHolder[];
  signOff: SignOffStep[];
  chains: ChainSecurity[];
};

const ZERO = /^0x0{40}$/i;

/** An address read from a contract: null when it's the zero address. */
export function nonZero(address: string | null | undefined): string | null {
  return address && !ZERO.test(address) ? address : null;
}

/** Seconds since 1970 (as read from a contract) to an ISO time; null for 0. */
export function isoFromSeconds(seconds: bigint | number | null | undefined): string | null {
  const value = Number(seconds ?? 0);
  return value > 0 ? new Date(value * 1000).toISOString() : null;
}

/** A disputed Verify question's clock: the 48-hour target for the dispute vote and the 7-day timeout (D2). */
export function disputeTimes(filedAtSeconds: bigint | number): { filedAt: string; targetAt: string; timeoutAt: string } {
  const filed = Number(filedAtSeconds) * 1000;
  return {
    filedAt: new Date(filed).toISOString(),
    targetAt: new Date(filed + DISPUTE_TARGET_MS).toISOString(),
    timeoutAt: new Date(filed + DISPUTE_TIMEOUT_MS).toISOString(),
  };
}

/** USD with 8 decimals to a short price text, without floating-point rounding of large values. */
export function formatUsd8(value: bigint): string {
  const whole = value / 100_000_000n;
  const cents = (value % 100_000_000n) / 1_000_000n;
  return `$${whole.toLocaleString("en-US")}.${cents.toString().padStart(2, "0")}`;
}

/** What a Quick Rounds contract's last price says, in words. Empty when nothing needs a look. */
export function quickRoundAlerts(input: { lastRecordedAtMs: number | null; paused: boolean | null }, now: number): string[] {
  const alerts: string[] = [];
  if (input.paused) alerts.push("Bets are paused.");
  if (input.lastRecordedAtMs === null) return alerts;
  const age = now - input.lastRecordedAtMs;
  const minutes = Math.round(age / 60_000);
  if (age > PRICE_RESTART_MS) {
    alerts.push(`No price for ${Math.round(age / 3_600_000)} h. The next price is recorded without the move check, so check it by hand (AUD-L6).`);
  } else if (age > PRICE_REFUND_MS) {
    alerts.push(`No price for ${minutes} min. Rounds that needed it will refund.`);
  } else if (age > PRICE_LATE_MS) {
    alerts.push(`No price for ${minutes} min. The price bot may be stopped.`);
  }
  return alerts;
}

/** The Agent Allowance this chain's targets should point to, when it is deployed there. */
export function expectedGatewayFor(contractKey: string, allowance: string | null): string | null {
  return needsAgentGateway(contractKey) && allowance ? allowance : null;
}
