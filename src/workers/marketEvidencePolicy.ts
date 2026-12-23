import { isValidatorDecidedSource } from "../services/validatorDecided.js";
/** Default time the bot keeps trying after a market's time. After it, the owner and validators are told. */
export const DEFAULT_EVIDENCE_WINDOW_MINUTES = 120;
export const EVIDENCE_GRACE_MS = DEFAULT_EVIDENCE_WINDOW_MINUTES * 60_000;

const CATEGORY_WINDOW_ENV: Record<string, string> = {
  "Digital Assets": "MARKET_EVIDENCE_DIGITAL_ASSETS_WINDOW_MINUTES",
  RWA: "MARKET_EVIDENCE_RWA_WINDOW_MINUTES",
  Sports: "MARKET_EVIDENCE_SPORTS_WINDOW_MINUTES",
  Economics: "MARKET_EVIDENCE_ECONOMICS_WINDOW_MINUTES",
  Regional: "MARKET_EVIDENCE_REGIONAL_WINDOW_MINUTES",
};

/** How long the bot keeps trying for a category: its own setting, else MARKET_EVIDENCE_WINDOW_MINUTES, else 2 hours. */
export function evidenceWindowMs(category?: string, env: NodeJS.ProcessEnv = process.env): number {
  const positive = (value: string | undefined) => {
    const minutes = Number(value);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : undefined;
  };
  const key = category ? CATEGORY_WINDOW_ENV[category] : undefined;
  const minutes = (key ? positive(env[key]) : undefined) ?? positive(env.MARKET_EVIDENCE_WINDOW_MINUTES) ?? DEFAULT_EVIDENCE_WINDOW_MINUTES;
  return minutes * 60_000;
}

/**
 * A FRED market about one day (query.start and query.end set, the observeFredDay templates) keeps being tried for this
 * long after its time. FRED files a daily series such as DGS10, DGS2 or VIXCLS the next business day at about 3:15 PM
 * US Central (about 21:15 UTC), some 8 hours after these markets' 13:30 UTC result time, so a 2-hour window always
 * ended before FRED had the figure (23 Dec 2026, market #1759). 20 hours reaches 09:30 UTC the day after, still a day
 * inside the validators' time.
 */
export const FRED_DAY_EVIDENCE_WINDOW_MS = 20 * 3_600_000;

/** Pure: whether a rule reads FRED for one fixed day. */
export function isFredDayRule(rule: EvidenceCandidate["resolutionRule"]): boolean {
  if (String(rule?.sourceId ?? "").trim().toLowerCase() !== "fred") return false;
  const query = rule?.query;
  return typeof query?.start === "string" && query.start.length > 0 && typeof query?.end === "string" && query.end.length > 0;
}

/** The moment the bot stops trying for a market: the later of its observation and resolution time, plus the window. */
export function evidenceWindowEndsAt(proposal: EvidenceCandidate, env: NodeJS.ProcessEnv = process.env): number {
  const resolves = Date.parse(String(proposal.resolvesAt));
  const observation = Date.parse(String(proposal.resolutionRule?.observationTime ?? ""));
  const window = Math.max(evidenceWindowMs(proposal.category, env), isFredDayRule(proposal.resolutionRule) ? FRED_DAY_EVIDENCE_WINDOW_MS : 0);
  return Math.max(resolves, Number.isFinite(observation) ? observation : resolves) + window;
}

/**
 * Sources whose figure is final only some hours after the period ends (tomorrow's weather, air or sea; an app's
 * stablecoin flows, which AfriFlux finishes at about 05:36 UTC the next morning).
 * Their figure is final only at the market's result time, so evidence is collected from then on, never at close: an
 * earlier reading is a forecast or a part day (owner, 13 Dec 2026).
 */
export const DAY_EVIDENCE_SOURCES = new Set(["open-meteo", "afriflux"]);

/** Pure: the earliest moment evidence may be collected for a market. */
export function evidenceReadyAt(proposal: EvidenceCandidate): number {
  const observation = Date.parse(String(proposal.resolutionRule?.observationTime ?? ""));
  const source = String(proposal.resolutionRule?.sourceId ?? "").trim().toLowerCase();
  const resolves = Date.parse(String(proposal.resolvesAt));
  if (DAY_EVIDENCE_SOURCES.has(source) && Number.isFinite(resolves)) return Math.max(resolves, Number.isFinite(observation) ? observation : resolves);
  return Number.isFinite(observation) ? observation : -Infinity;
}

/** Pure: stored evidence collected before the market's ready time (a forecast or part day), to be collected again. */
export function isPrematureEvidence(proposal: EvidenceCandidate, retrievedAt: string | Date): boolean {
  const retrieved = Date.parse(String(retrievedAt instanceof Date ? retrievedAt.toISOString() : retrievedAt));
  return Number.isFinite(retrieved) && retrieved < evidenceReadyAt(proposal);
}

export type EvidenceCandidate = {
  status: string;
  category?: string;
  resolvesAt: string | Date;
  resolutionRule?: { sourceId?: string; observationTime?: string; query?: Record<string, unknown> };
};

/**
 * Select approved proposals the bot can collect provider evidence for right now:
 * - the market uses a data provider (validator-decided markets have nothing to collect),
 * - its observation time has arrived (collecting earlier always fails and would use up a slot),
 * - and it is not far past its resolution time.
 * The soonest deadline comes first.
 */
export function selectEvidenceEligibleProposals<T extends EvidenceCandidate>(proposals: T[], now = Date.now()): T[] {
  return proposals
    .filter((proposal) => {
      if (proposal.status !== "APPROVED") return false;
      const source = String(proposal.resolutionRule?.sourceId ?? "").trim().toLowerCase();
      if (isValidatorDecidedSource(source)) return false;
      const resolves = Date.parse(String(proposal.resolvesAt));
      if (!Number.isFinite(resolves)) return false;
      if (evidenceReadyAt(proposal) > now) return false;
      return now <= evidenceWindowEndsAt(proposal);
    })
    .sort((a, b) => Date.parse(String(a.resolvesAt)) - Date.parse(String(b.resolvesAt)));
}

/** The longest the admin is still told about a missed market, so old history never floods the group. */
export const MISSED_ALERT_MAX_AGE_MS = 3 * 24 * 3_600_000;

/**
 * Approved provider-backed proposals whose bot window has closed. If none of them has stored evidence,
 * the admin has to collect it by hand.
 */
export function selectEvidenceMissedProposals<T extends EvidenceCandidate>(proposals: T[], now = Date.now()): T[] {
  return proposals.filter((proposal) => {
    if (proposal.status !== "APPROVED") return false;
    const source = String(proposal.resolutionRule?.sourceId ?? "").trim().toLowerCase();
    if (isValidatorDecidedSource(source)) return false;
    const resolves = Date.parse(String(proposal.resolvesAt));
    if (!Number.isFinite(resolves)) return false;
    const lastUseful = evidenceWindowEndsAt(proposal);
    return now > lastUseful && now - lastUseful <= MISSED_ALERT_MAX_AGE_MS;
  });
}
